import Cocoa
import Foundation

enum UIVariant: Int, CaseIterable {
    case baseline = 0
    case polish = 1
    case redesign = 2
    case v21 = 3
    case v30 = 4

    var id: String {
        switch self {
        case .baseline: return "baseline"
        case .polish: return "polish"
        case .redesign: return "redesign"
        case .v21: return "v21"
        case .v30: return "v30"
        }
    }

    var title: String {
        switch self {
        case .baseline: return "原始版"
        case .polish: return "优化版"
        case .redesign: return "重构版"
        case .v21: return "v2.1"
        case .v30: return "v3.0"
        }
    }

    var subtitle: String {
        switch self {
        case .baseline: return "原始版 · dev/v2.0"
        case .polish: return "优化版 · exp/astra-polish"
        case .redesign: return "重构版 · exp/astra-redesign"
        case .v21: return "设计工作台 · dev/v2.1"
        case .v30: return "画布设计助手 · v3.0 预览版"
        }
    }

    static func from(id: String) -> UIVariant? {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        return UIVariant.allCases.first { $0.id == trimmed }
    }

    static func from(gitBranch: String) -> UIVariant {
        let b = gitBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        if ["dev/v3.0", "main", "release/v3.0"].contains(b) { return .v30 }
        if ["dev/v2.1", "release/v2.1"].contains(b) { return .v21 }
        if b == "exp/astra-redesign" { return .redesign }
        if b == "exp/astra-polish" { return .polish }
        return .baseline
    }
}

class LauncherController: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var statusDot: NSView!
    var statusLabel: NSTextField!
    var variantControl: NSSegmentedControl!
    var variantDescLabel: NSTextField!
    var detailLabel: NSTextField!
    var startBtn: NSButton!
    var stopBtn: NSButton!
    var openBtn: NSButton!

    var serverProcess: Process?
    var pollTimer: Timer?
    var isBusy = false
    var isRunning = false
    var selectedVariant: UIVariant = .v30
    var launcherPID: URL { projectRoot.appendingPathComponent("storage/launcher.pid") }
    var activeJobs = 0

    let port = 8000
    let variantDefaultsKey = "aigc_selected_ui_variant"
    let markerFileName = ".aigc-variant"
    var healthURL: URL { URL(string: "http://127.0.0.1:\(port)/api/v1/health")! }

    func freshAppURL(for variant: UIVariant) -> URL {
        let ts = Int(Date().timeIntervalSince1970)
        return URL(string: "http://127.0.0.1:\(port)/?ui=\(variant.id)&t=\(ts)")!
    }

    lazy var healthSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        return URLSession(configuration: cfg)
    }()

    var projectRoot: URL {
        Bundle.main.bundleURL.deletingLastPathComponent()
    }

    func hasPackage(_ variant: UIVariant) -> Bool {
        FileManager.default.fileExists(atPath: buildDir(for: variant).appendingPathComponent("index.html").path)
    }

    var frontendDistURL: URL {
        projectRoot.appendingPathComponent("frontend/dist")
    }

    var uiBuildsRootURL: URL {
        projectRoot.appendingPathComponent("storage/ui-builds")
    }

    func buildDir(for variant: UIVariant) -> URL {
        uiBuildsRootURL.appendingPathComponent(variant.id)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // A removable disk can require a first-use macOS prompt. Keep the
        // window responsive even while the system waits for that decision.
        isBusy = true
        setupWindow()
        variantControl.isEnabled = false
        variantControl.selectedSegment = -1
        startBtn.isEnabled = false
        stopBtn.isEnabled = false
        statusLabel.stringValue = "正在读取项目中的界面版本…"
        variantDescLabel.stringValue = "首次使用时，请在系统提示中允许访问项目所在磁盘"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let initial = self.detectInitialVariant()
            DispatchQueue.main.async {
                self.selectedVariant = initial
                self.isBusy = false
                self.checkHealth()
            }
        }
        pollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            guard let self = self, !self.isBusy else { return }
            self.checkHealth()
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    // MARK: - Window Setup

    func setupWindow() {
        let rect = NSRect(x: 0, y: 0, width: 376, height: 262)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Frame Studio 启动器"
        window.center()
        window.isReleasedWhenClosed = false
        window.backgroundColor = NSColor.windowBackgroundColor

        let content = NSView(frame: rect)
        window.contentView = content

        // Title
        let titleLabel = NSTextField(labelWithString: "Frame Studio · AI 设计工作台")
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = NSColor.labelColor
        titleLabel.frame = NSRect(x: 24, y: 218, width: 328, height: 22)
        content.addSubview(titleLabel)

        // Status Dot
        statusDot = NSView(frame: NSRect(x: 24, y: 194, width: 9, height: 9))
        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 4.5
        statusDot.layer?.backgroundColor = NSColor.systemGray.cgColor
        content.addSubview(statusDot)

        // Status Text
        statusLabel = NSTextField(labelWithString: "正在检测服务状态...")
        statusLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        statusLabel.textColor = NSColor.secondaryLabelColor
        statusLabel.frame = NSRect(x: 40, y: 189, width: 312, height: 18)
        content.addSubview(statusLabel)

        // Version Switcher Header
        let verTitle = NSTextField(labelWithString: "前端界面版本")
        verTitle.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        verTitle.textColor = NSColor.secondaryLabelColor
        verTitle.frame = NSRect(x: 24, y: 156, width: 120, height: 16)
        content.addSubview(verTitle)

        // The display order is stable, including when the current build is missing.
        variantControl = NSSegmentedControl(
            labels: UIVariant.allCases.map { $0.title },
            trackingMode: .selectOne,
            target: self,
            action: #selector(handleVariantChanged(_:))
        )
        variantControl.segmentStyle = .rounded
        variantControl.controlSize = .regular
        variantControl.selectedSegment = selectedVariant.rawValue
        variantControl.frame = NSRect(x: 24, y: 122, width: 328, height: 28)
        for idx in 0..<UIVariant.allCases.count {
            variantControl.setWidth(floor(320 / CGFloat(UIVariant.allCases.count)), forSegment: idx)
        }
        content.addSubview(variantControl)

        // Version Subtitle
        variantDescLabel = NSTextField(labelWithString: selectedVariant.subtitle)
        variantDescLabel.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        variantDescLabel.textColor = NSColor.secondaryLabelColor
        variantDescLabel.frame = NSRect(x: 24, y: 100, width: 328, height: 16)
        content.addSubview(variantDescLabel)

        // Two primary buttons: 启动 / 结束
        startBtn = NSButton(title: "启动", target: self, action: #selector(handleStart))
        startBtn.bezelStyle = .rounded
        startBtn.controlSize = .large
        startBtn.keyEquivalent = "\r"
        startBtn.frame = NSRect(x: 22, y: 50, width: 160, height: 38)
        content.addSubview(startBtn)

        stopBtn = NSButton(title: "结束", target: self, action: #selector(handleStop))
        stopBtn.bezelStyle = .rounded
        stopBtn.controlSize = .large
        stopBtn.frame = NSRect(x: 194, y: 50, width: 160, height: 38)
        content.addSubview(stopBtn)

        // Footer detail + Open Browser link
        detailLabel = NSTextField(labelWithString: "地址：http://127.0.0.1:\(port)")
        detailLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        detailLabel.textColor = NSColor.secondaryLabelColor
        detailLabel.frame = NSRect(x: 24, y: 18, width: 220, height: 16)
        content.addSubview(detailLabel)

        openBtn = NSButton(title: "打开网页 ↗", target: self, action: #selector(handleOpenBrowser))
        openBtn.isBordered = false
        openBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        openBtn.contentTintColor = NSColor(calibratedRed: 0.13, green: 0.49, blue: 0.91, alpha: 1.0)
        openBtn.frame = NSRect(x: 270, y: 15, width: 82, height: 22)
        openBtn.isHidden = true
        content.addSubview(openBtn)

        window.makeKeyAndOrderFront(nil)
    }

    func updateUI(running: Bool, message: String? = nil, busyDot: Bool = false) {
        DispatchQueue.main.async {
            self.isRunning = running
            if let msg = message {
                self.statusLabel.stringValue = msg
            } else {
                self.statusLabel.stringValue = running
                    ? "运行中 · \(self.selectedVariant.title)" + (self.activeJobs > 0 ? " · \(self.activeJobs) 项生成中" : "")
                    : "已停止 · \(self.selectedVariant.title)"
            }
            if busyDot || self.isBusy {
                self.statusDot.layer?.backgroundColor = NSColor.systemOrange.cgColor
            } else if running {
                self.statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.49, blue: 0.91, alpha: 1.0).cgColor
            } else {
                self.statusDot.layer?.backgroundColor = NSColor(calibratedWhite: 0.65, alpha: 1.0).cgColor
            }
            self.variantControl.selectedSegment = self.selectedVariant.rawValue
            self.variantControl.isEnabled = !self.isBusy
            for variant in UIVariant.allCases {
                let available = self.hasPackage(variant) || variant == self.selectedVariant
                self.variantControl.setEnabled(available, forSegment: variant.rawValue)
            }
            self.variantDescLabel.stringValue = self.selectedVariant.subtitle
            self.startBtn.isEnabled = !self.isBusy && !running
            self.stopBtn.isEnabled = !self.isBusy && running
            self.openBtn.isHidden = !running
        }
    }

    // MARK: - Variant Management

    func readCurrentGitBranch() -> String {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        proc.arguments = ["rev-parse", "--abbrev-ref", "HEAD"]
        proc.currentDirectoryURL = projectRoot
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        } catch {
            return ""
        }
    }

    func readDistMarker() -> UIVariant? {
        let markerURL = frontendDistURL.appendingPathComponent(markerFileName)
        guard let raw = try? String(contentsOf: markerURL, encoding: .utf8) else { return nil }
        return UIVariant.from(id: raw)
    }

    func detectInitialVariant() -> UIVariant {
        let index = frontendDistURL.appendingPathComponent("index.html")
        if FileManager.default.fileExists(atPath: index.path) {
            if let marked = readDistMarker() { return marked }
            return manualVariant(index: index)
        }
        if let saved = UserDefaults.standard.string(forKey: variantDefaultsKey),
           let v = UIVariant.from(id: saved), hasPackage(v) { return v }
        return .v30
    }

    // A branch switch does not prove that dist belongs to that branch.
    // First match an existing package; never reassign a known package to HEAD.
    func manualVariant(index: URL) -> UIVariant {
        for variant in UIVariant.allCases {
            if FileManager.default.contentsEqual(atPath: index.path,
                 andPath: buildDir(for: variant).appendingPathComponent("index.html").path) {
                return variant
            }
        }
        let text = (try? String(contentsOf: index, encoding: .utf8)) ?? ""
        if text.contains("name=\"aigc-interface\" content=\"v30\"") { return .v30 }
        if text.contains("name=\"aigc-interface\" content=\"v21\"") { return .v21 }
        return UIVariant.from(gitBranch: readCurrentGitBranch())
    }

    func install(from source: URL, to destination: URL, marker: UIVariant?) throws {
        let fm = FileManager.default
        let parent = destination.deletingLastPathComponent()
        try fm.createDirectory(at: parent, withIntermediateDirectories: true)
        let stage = parent.appendingPathComponent(".aigc-stage-" + UUID().uuidString)
        defer { try? fm.removeItem(at: stage) }
        try fm.copyItem(at: source, to: stage)
        let index = stage.appendingPathComponent("index.html")
        guard let text = try? String(contentsOf: index, encoding: .utf8), text.contains("<script") else {
            throw NSError(domain:"FrameStudioLauncher", code: 400, userInfo:[NSLocalizedDescriptionKey:"前端入口不可用，已保留原版本"])
        }
        if let marker = marker {
            try marker.id.write(to: stage.appendingPathComponent(markerFileName), atomically: true, encoding: .utf8)
        }
        if !fm.fileExists(atPath: destination.path) {
            try fm.moveItem(at: stage, to: destination)
            return
        }
        // Switch the complete tree in one operation on APFS. The fallback
        // preserves the previous package even on volumes without RENAME_SWAP.
        if renamex_np(stage.path, destination.path, UInt32(RENAME_SWAP)) == 0 { return }
        let old = parent.appendingPathComponent(".aigc-previous-" + UUID().uuidString)
        try fm.moveItem(at: destination, to: old)
        do {
            try fm.moveItem(at: stage, to: destination)
        } catch {
            try fm.moveItem(at: old, to: destination)
            throw error
        }
        try? fm.removeItem(at: old)
    }

    func activateVariant(_ variant: UIVariant) throws {
        let fm = FileManager.default
        let distIndex = frontendDistURL.appendingPathComponent("index.html")
        if fm.fileExists(atPath: distIndex.path), readDistMarker() == nil {
            let manual = manualVariant(index: distIndex)
            let known = buildDir(for: manual).appendingPathComponent("index.html")
            if !fm.contentsEqual(atPath: distIndex.path, andPath: known.path) {
                let contents = try String(contentsOf: distIndex, encoding: .utf8)
                if (manual == .v21 || manual == .v30) && contents.contains("name=\"aigc-interface\" content=\"\(manual.id)\"") {
                    try install(from: frontendDistURL, to: buildDir(for: manual), marker: nil)
                } else {
                    // Unidentified local build: keep a separate copy. Do not
                    // overwrite a known package based only on a branch name.
                    let backup = projectRoot.appendingPathComponent("storage/manual-ui/" + UUID().uuidString)
                    try install(from: frontendDistURL, to: backup, marker: nil)
                }
            }
        }
        let source = buildDir(for: variant)
        guard fm.fileExists(atPath: source.appendingPathComponent("index.html").path) else {
            throw NSError(domain: "FrameStudioLauncher", code: 404,
                userInfo: [NSLocalizedDescriptionKey: "未找到「\(variant.title)」前端包，请检查 ui-builds/\(variant.id)"])
        }
        try install(from: source, to: frontendDistURL, marker: variant)
    }

    @objc func handleVariantChanged(_ sender: NSSegmentedControl) {
        guard !isBusy, let nextVariant = UIVariant(rawValue: sender.selectedSegment) else { return }
        let wasRunning = isRunning
        let previousVariant = selectedVariant
        selectedVariant = nextVariant

        isBusy = true
        updateUI(
            running: wasRunning,
            message: wasRunning ? "正在切换至「\(nextVariant.title)」并打开页面…" : "正在切换至「\(nextVariant.title)」...",
            busyDot: true
        )

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                try self.activateVariant(nextVariant)
            } catch {
                self.selectedVariant = previousVariant
                self.isBusy = false
                self.updateUI(running: wasRunning, message: error.localizedDescription)
                return
            }

            UserDefaults.standard.set(nextVariant.id, forKey: self.variantDefaultsKey)
            if wasRunning {
                // StaticFiles reads dist per request. The worker must stay alive
                // while a local CLI is producing an image or a paid job is running.
                self.waitUntilReady(attemptsLeft: 24, openBrowserOnReady: true, readyMessage: "已切换至「\(nextVariant.title)」· 服务持续运行")
            } else {
                self.isBusy = false
                self.updateUI(running: false, message: "已切换至「\(nextVariant.title)」· 点击启动")
            }
        }
    }

    // MARK: - Health & Server Lifecycle

    func checkHealth(completion: ((Bool) -> Void)? = nil) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.0
        healthSession.dataTask(with: req) { [weak self] bytes, resp, err in
            let envelope = bytes.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let data = envelope?["data"] as? [String: Any]
            let ok = (err == nil) && ((resp as? HTTPURLResponse)?.statusCode == 200) &&
                (envelope?["ok"] as? Bool == true) && (data?["version"] is String) && (data?["mode"] is String)
            if ok { DispatchQueue.main.async { self?.activeJobs = data?["active_tasks"] as? Int ?? 0 } }
            if let self = self, !self.isBusy {
                self.updateUI(running: ok)
            }
            completion?(ok)
        }.resume()
    }

    @objc func handleOpenBrowser() {
        NSWorkspace.shared.open(freshAppURL(for: selectedVariant))
    }

    @objc func handleStart() {
        guard !isBusy else { return }
        isBusy = true
        updateUI(running: false, message: "正在准备「\(selectedVariant.title)」并启动服务…", busyDot: true)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                try self.activateVariant(self.selectedVariant)
            } catch {
                self.isBusy = false
                self.updateUI(running: false, message: error.localizedDescription)
                return
            }
            self.launchServerProcess(openBrowserOnReady: true, customReadyMessage: "已启动「\(self.selectedVariant.title)」· 自动打开浏览器")
        }
    }

    func launchServerProcess(openBrowserOnReady: Bool, customReadyMessage: String) {
        let backendDir = projectRoot.appendingPathComponent("backend")
        let venvPython = backendDir.appendingPathComponent(".venv/bin/python")
        let logFile = projectRoot.appendingPathComponent("storage/launcher.log")

        if !FileManager.default.fileExists(atPath: venvPython.path) {
            isBusy = false
            updateUI(running: false, message: "请先在项目根目录运行 bash scripts/start.sh --setup-only")
            return
        }

        try? FileManager.default.createDirectory(
            at: projectRoot.appendingPathComponent("storage"),
            withIntermediateDirectories: true
        )
        FileManager.default.createFile(atPath: logFile.path, contents: nil)

        let proc = Process()
        proc.executableURL = venvPython
        proc.arguments = ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "\(port)"]
        proc.currentDirectoryURL = backendDir
        if let fh = FileHandle(forWritingAtPath: logFile.path) {
            proc.standardOutput = fh
            proc.standardError = fh
        }

        do {
            try proc.run()
            self.serverProcess = proc
            try? String(proc.processIdentifier).write(to: launcherPID, atomically: true, encoding: .utf8)
            waitUntilReady(attemptsLeft: 40, openBrowserOnReady: openBrowserOnReady, readyMessage: customReadyMessage)
        } catch {
            isBusy = false
            updateUI(running: false, message: "启动失败：\(error.localizedDescription)")
        }
    }

    func waitUntilReady(attemptsLeft: Int, openBrowserOnReady: Bool, readyMessage: String) {
        if attemptsLeft <= 0 {
            isBusy = false
            updateUI(running: false, message: "启动超时，请查看 storage/launcher.log")
            return
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self = self else { return }
            self.checkHealth { ok in
                if ok {
                    self.isBusy = false
                    self.updateUI(running: true, message: readyMessage)
                    if openBrowserOnReady {
                        let targetURL = self.freshAppURL(for: self.selectedVariant)
                        DispatchQueue.main.async {
                            NSWorkspace.shared.open(targetURL)
                        }
                    }
                } else {
                    self.waitUntilReady(attemptsLeft: attemptsLeft - 1, openBrowserOnReady: openBrowserOnReady, readyMessage: readyMessage)
                }
            }
        }
    }

    func outputOf(_ command: String, _ arguments: [String]) -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath:command)
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let bytes = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return String(data:bytes, encoding:.utf8) ?? ""
        } catch { return "" }
    }

    func stopServerSync() -> Bool {
        // Do not signal browser processes or unrelated servers on this port.
        if let process = serverProcess, process.isRunning {
            process.terminate()
        } else {
            guard let raw = try? String(contentsOf: launcherPID,encoding:.utf8),
                  let pid = Int32(raw), pid > 1 else { return false }
            let args = outputOf("/bin/ps", ["-p", raw, "-o", "command="])
            let listen = outputOf("/usr/sbin/lsof", ["-nP", "-a", "-p", raw, "-iTCP:\(port)", "-sTCP:LISTEN", "-Fp"])
            let executable = projectRoot.appendingPathComponent("backend/.venv/bin/python").path
            guard args.contains(executable + " -m uvicorn app.main:app --host 127.0.0.1 --port \(port)"),
                  listen.split(separator:"\n").contains(Substring("p" + raw)) else { return false }
            guard kill(pid, SIGTERM) == 0 else { return false }
        }
        serverProcess = nil
        try? FileManager.default.removeItem(at: launcherPID)
        Thread.sleep(forTimeInterval: 0.45)
        return true
    }

    @objc func handleStop() {
        guard !isBusy else { return }
        if activeJobs > 0 {
            let alert = NSAlert()
            alert.messageText = "仍有 \(activeJobs) 项生成任务"
            alert.informativeText = "结束服务可能使本机生图中断。切换界面可以保留正在执行的任务。"
            alert.addButton(withTitle:"继续运行")
            alert.addButton(withTitle:"仍然结束")
            if alert.runModal() != .alertSecondButtonReturn { return }
        }
        isBusy = true
        updateUI(running: true, message: "正在停止服务…", busyDot: true)
        DispatchQueue.global().async { [weak self] in
            guard let self = self else { return }
            let stopped = self.stopServerSync()
            self.isBusy = false
            if stopped {
                self.checkHealth()
            } else {
                self.updateUI(running: true, message: "服务由外部启动，请在原窗口结束")
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = LauncherController()
app.delegate = delegate
app.run()

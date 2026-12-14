#!/usr/bin/env python3
"""对交付的 Dify 快照运行离线测试。不连云端、不触发搜索或生图。
需要 Python 3.10+，读取 YAML 时优先使用 PyYAML，也能使用 macOS 的 Ruby。
"""
from hashlib import sha256
from pathlib import Path
import json
import re
import shutil
import subprocess
import unittest
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parent
BUNDLE = ROOT / 'Frame-Studio-Agent.ifpkg'
DIGEST = 'e49953a3c46c5d9d34a7503cd91a46bad904bddf87dfddeb59852e3372eaa6cb'


def parse_yaml(content):
    try:
        import yaml
        return yaml.safe_load(content)
    except ImportError:
        if not shutil.which("ruby"):
            raise SystemExit("运行离线测试需要 PyYAML 或 Ruby。导入应用不需要安装测试依赖。")
        return json.loads(subprocess.check_output(
            ['ruby', '-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'],
            input=content,
        ))


def load():
    # 本套测试仅执行已经检查的那份原始导出包中的代码节点。
    if sha256(BUNDLE.read_bytes()).hexdigest() != DIGEST:
        raise SystemExit("文件与本次交付的包不同，停止执行。请先检查新版本的代码。")
    with ZipFile(BUNDLE) as package:
        if sorted(package.namelist()) != ["app.yaml", "manifest.yaml"]:
            raise SystemExit("应用包文件列表有变化。")
        content = package.read("app.yaml")
        manifest = parse_yaml(package.read("manifest.yaml"))
        if (manifest["format"] != "dify.app" or manifest["format_version"] != 2 or
                manifest["apps"] != [{"path":"app.yaml", "size":len(content), "sha256":sha256(content).hexdigest()}]):
            raise SystemExit("应用包清单、内容长度或校验值不一致。")
        if content != (ROOT / 'Frame-Studio-Agent.yml').read_bytes():
            raise SystemExit("独立 YAML 与导出包内容不一致。")
    return parse_yaml(content)


APP = load()
WORK = APP['workflow']
NODES = {node['id']: node['data'] for node in WORK['graph']['nodes']}
TITLES = {node['title']: node for node in NODES.values()}


def code(name):
    node = TITLES[name]
    assert node['type'] == 'code' and node['code_language'] == 'python3'
    loc = {}
    exec(compile(node['code'], name, "exec"), loc)
    return loc['main']


prep = code('识别需求与约束')
review = code('检查数量与约束')
sources = code('核对来源')
deliver = code('整理回复与校验计划')


def ask(q, files=None, models=None, templates=None, refs=None, history="{}"):
    return prep(q, files or [], *(json.dumps(x or [],ensure_ascii=False) for x in (models, templates, refs)), history)


def result(raw, mode='plain', cat='{}', refs='[]', net='no', state='{}', targets='[]'):
    return deliver(raw, mode, cat, refs, net, state, targets)


def proposal():
    return json.dumps({'cards':[
        {'name':'折纸小店','copy':'入口做折纸门面。'},
        {'name':'蓝色书签','copy':'整页用蓝色书签作线索。'},
        {'name':'橘色街灯','copy':'橘色街灯照亮书名。'}
    ]},ensure_ascii=False)


class Graph(unittest.TestCase):
    def test_portability(self):
        self.assertEqual(APP['kind'], 'app')
        self.assertFalse(WORK['environment_variables'])
        self.assertFalse(WORK.get('rag_pipeline_variables'))
        self.assertEqual(len(NODES), 20)
        self.assertEqual(len(WORK['graph']['edges']), 23)
        self.assertEqual([v['value'] for v in WORK['conversation_variables']], ['{}'])
        plugins={d['value']['marketplace_plugin_unique_identifier'].split(':')[0] for d in APP['dependencies']}
        self.assertEqual(plugins, {'langgenius/agent','langgenius/deepseek','langgenius/tavily'})
        start=next(n for n in NODES.values() if n['type']=='start')
        for var in start['variables']:
            self.assertFalse(var['required'])
            self.assertEqual(var['default'],'[]')
        self.assertEqual(WORK['features']['file_upload']['number_limits'],3)

    def test_model_and_tools(self):
        self.assertEqual(APP['app']['mode'], 'advanced-chat')
        seen = []
        for n in NODES.values():
            if n['type']=='llm':
                seen.append(n['model'])
            if n['type']=='agent':
                ap=n['agent_parameters']
                seen.append(ap['model']['value'])
                self.assertEqual({t['tool_name'] for t in ap['tools']['value'] if t['enabled']},
                                 {'tavily_search','tavily_extract'})
                self.assertEqual(n['error_strategy'],'fail-branch')
        self.assertEqual(len(seen),4)
        for model in seen:
            self.assertEqual(model.get('name') or model.get('model'),'deepseek-v4-flash')
            self.assertEqual(model['provider'],'langgenius/deepseek/deepseek')
            self.assertFalse(model['completion_params']['thinking'])
        self.assertFalse(any(n['type'] in ('http-request','tool') for n in NODES.values()))

    def test_topology(self):
        graph=WORK['graph']
        first=next(i for i,n in NODES.items() if n['type']=='start')
        last=next(i for i,n in NODES.items() if n['type']=='answer')
        paths=set()
        def walk(a, visited):
            self.assertNotIn(a,visited)
            paths.add(a)
            children=[e['target'] for e in graph['edges'] if e['source']==a]
            if not children:self.assertEqual(a,last)
            for b in children:walk(b,visited | {a})
        walk(first,set())
        self.assertEqual(paths,set(NODES))
        self.assertTrue(any(e['sourceHandle']=='fail-branch' for e in graph['edges']))
        self.assertIn('.answer#',NODES[last]['answer'])
        self.assertEqual({v['variable'] for v in NODES[first]['variables']},
                         {'available_templates','available_models','selected_canvas_nodes'})
        self.assertIn('design_focus',{v['name'] for v in WORK['conversation_variables']})
        upload=WORK['features']['file_upload']
        self.assertTrue(upload['enabled'])
        self.assertTrue({'image','document'} <= set(upload['allowed_file_types']))

    def test_trigger(self):
        for q in ('分别联网查 Spotify Wrapped 和微信读书的案例','搜集 UI 参考图','查一下官网','帮我调研校园招聘活动案例','阅读 https://example.org/'):
            self.assertEqual(ask(q)['search'],'yes',q)
        for q in ('别联网查案例','一律不联网','先不用上网，给三个方向','设计搜索框与搜索结果页','设计一个联网搜索开关的 UI','帮我看看图','写两条待办'):
            self.assertEqual(ask(q)['search'],'no',q)

    def test_request_not_execution(self):
        models=[{'id':'image01','name':'模型'}]
        for q in ('怎么生成一个IP','你能出图吗？','只给出图提示词，先不出图','请不要生成海报','给我3个创意方向，先别出图。','只想聊聊'):
            self.assertNotIn(ask(q,models=models)['kind'],('draft','empty'),q)
        self.assertEqual(ask('按两个方案分别出图',models=models)['kind'],'draft')
        self.assertEqual(ask('帮我生成一张海报')['kind'],'empty')

    def test_quantities(self):
        expected=[('有150家企业，给三个不同的视觉方向','ideas','3'),
                  ('给4屏H5结构，每屏有文字和交互','screens','4'),
                  ('规划四页画册，逐页讲','screens','4'),
                  ('有150家企业，给2个方向','ideas','2'),
                  ('保留方向二，控制在6屏以内','screens','6')]
        for q,k,n in expected:
            r=ask(q)
            self.assertEqual((r['kind'],r['count']),(k,n),q)
        self.assertNotEqual(ask('只改第2屏，给文案')['kind'],'screens')

    def test_focus(self):
        state=result(proposal(),'ideas')['design_state']
        for q in ('第二个方向不错，做四屏','选B，帮我深化','确定第二案','沿用方案二'):
            picked=ask(q,history=state)
            self.assertEqual(json.loads(picked['state'])['picked'],2,q)
            self.assertIn('蓝色书签',picked['scope'])
            self.assertNotIn('橘色街灯',picked['scope'])
        c=ask('只改第3屏，语气温柔点。',history=picked['state'])
        self.assertEqual(json.loads(c['state'])['picked'],2)
        self.assertEqual(ask('换个项目。给我想开学典礼主题',history=c['state'])['state'],'{}')
        self.assertNotIn('蓝色书签',ask('整理两条待办',history=c['state'])['scope'])

    def test_attachments(self):
        a=ask('帮我看看怎么优化这个 PPT', ['文档内容'*16000])
        self.assertEqual(a['kind'],'doc')
        self.assertIn('[节选]',a['assets'])
        self.assertLess(len(a['assets']),16300)
        b=ask('看标记1，这里写什么？',refs=[{'node_id':'b','image_index':2,
            'markers':[{'index':1,'x':0.855,'y':0.82,'label':'这里'}]}])
        self.assertIn('0.855',b['assets'])
        self.assertNotIn('F92',b['assets'])
        self.assertEqual(json.loads(b['catalog'])['references'],['b'])

    def test_client_numbers(self):
        wrong=proposal().replace('入口做折纸门面','120家企业入场')
        topic='校园双选会，150家企业，2027届毕业生，给我三个方向'
        self.assertIn('150家企业',ask(topic)['scope'])
        self.assertEqual(review(wrong,'ideas','3',topic)['redo'],'yes')
        note='某校 | https://source.edu.cn/fair | 120家企业设展提供导览图'
        evidence=sources(note,[{'tool_response':'https://source.edu.cn/fair'}])
        self.assertNotIn('120家',evidence['refs'])

    def test_revise(self):
        self.assertEqual(review(proposal(),'ideas','3','3个方向')['redo'],'no')
        self.assertEqual(review(proposal(),'ideas','2','2个方向')['redo'],'yes')
        self.assertEqual(review(proposal(),'screens','6','6屏以内')['redo'],'no')
        self.assertEqual(review('broken','ideas','3','')['redo'],'yes')
        bad=proposal().replace('入口做折纸门面','按阅读时长排序')
        self.assertEqual(review(bad,'screens','3','只有购书数量')['redo'],'yes')
        bad=proposal().replace('入口做折纸门面','每家企业都上台')
        self.assertEqual(review(bad,'ideas','3','招聘双选会')['redo'],'yes')


    def test_removed_data(self):
        user='客户只有购书数量、书名、作者、分类，不考虑复杂动画。保留创意，控制在6屏以内。'
        for unsupported in ('长按暂停动效','配一句书中名言','摘录原文','显示用户昵称','划线卡片'):
            bad=proposal().replace('入口做折纸门面',unsupported)
            self.assertEqual(review(bad,'screens','6',user)['redo'],'yes',unsupported)
        table=proposal().replace('入口做折纸门面','上图下表，原样放参数表').replace('整页用蓝色书签作线索','另一页放原表')
        self.assertEqual(review(table,'screens','3','手册给三页。参数表原样保留。')['redo'],'yes')
        bad=proposal().replace('整页用蓝色书签作线索','依赖地理坐标')
        state=result(bad,'ideas')['design_state']
        focus=ask('选第二案，预算有限，只有一个书名，给4屏',history=state)
        self.assertIn('蓝色书签',focus['scope'])
        self.assertNotIn('依赖地理坐标',focus['scope'])

    def test_sheet_and_passage(self):
        manual=proposal().replace('入口做折纸门面','左页排图片，右页写文案。')
        self.assertEqual(review(manual,'screens','3','三页产品手册')['redo'],'yes')
        space=proposal().replace('入口做折纸门面','2米通道内加图案让孩子踩踏。')
        self.assertEqual(review(space,'ideas','3','留2米通道')['redo'],'yes')
        self.assertIn('折扣',ask('只改第二屏，不要有促销感。')['scope'])

class Evidence(unittest.TestCase):
    def test_actual_tool_only(self):
        notes='1. 甲方学校 | https://school.edu.cn/abc | 简历点评\n乙方学校 | https://uni.edu/c | 交流桌\n其他 | https://madeup.example/d | 无证据'
        trace=[{'output':{'tool_response':'https://school.edu.cn/abc https://uni.edu/c',
                          'llm_response':'https://madeup.example/d'}}]
        t=json.dumps(['国内','海外'],ensure_ascii=False)
        refs=sources(notes,trace,t)['refs']
        self.assertEqual([r['topic'] for r in json.loads(refs)],['国内','海外'])
        self.assertNotIn("madeup",refs)
        self.assertEqual(sources(notes,[],t)['refs'],'[]')
        text=result('想法。链接： ；',refs=refs,net='yes',targets=t)['answer']
        self.assertEqual(text.count('](https://'),2)
        self.assertNotIn('链接：',text)

    def test_named_sources(self):
        note='参考A | https://a.example/ | 正文\n微信读书H5 | https://b.example/ | 内容'
        events=[{'tool_response': 'https://a.example/ https://b.example/'}]
        t=json.dumps(['微信读书','未查到品牌'])
        refs=sources(note,events,t)['refs']
        self.assertEqual(json.loads(refs)[0]['label'],'微信读书H5')
        text=result('构想',refs=refs,net='yes',targets=t)['answer']
        self.assertIn('未查到品牌',text)
        self.assertNotIn('a.example',text)
        self.assertIn('来源',result('这是构想',net='yes')['answer'])

    def test_pinned_url(self):
        target='https://press.example/watch/'
        user='请阅读 '+target+'，提取两个做法。'
        opts=ask(user)
        self.assertEqual(json.loads(opts['targets']),[target])
        self.assertEqual(ask('不要联网。'+user)['search'],'no')
        t=opts['targets']
        notes='另一篇 | https://press.example/watch/chapter/ | 原页 | 子页内容'
        trace=[{'tool_response':{'results':[{'url':target,'raw_content':'本页有配色与排字'}]}}]
        refs=json.loads(sources(notes,trace,t)['refs'])
        self.assertEqual([x['url'] for x in refs],[target])
        self.assertNotIn('子页内容',refs[0]['fact'])
        self.assertEqual(sources(notes,[{'tool_response':notes}],t)['refs'],'[]')
        trace=[{'tool_response':{'failed_results':[{'url':target,'error':'failed'}]}}]
        self.assertEqual(sources('页 | '+target+' | 原页 | 假信息',trace,t)['refs'],'[]')
        answer=result('虚假的内容',refs='[]',targets=t,net='yes')['answer']
        self.assertIn('指定网页',answer)
        self.assertNotIn('虚假的',answer)

    def test_blank_reference(self):
        refs=json.dumps([{"url":"https://test.edu/a","label":"海外Test University","kind":"解析"}])
        out=result("内容。案例参考：\n\n第二个做法。参考链接：",refs=refs,net='yes')['answer']
        self.assertNotIn('案例参考',out)
        self.assertNotIn('海外Test',out)
        self.assertIn('Test University·解析',out)

    def test_kind_and_preference(self):
        notes=('海外 FHI | https://wbl.example/college-and-career-fairs | 案例 | 方法建议\n'
               '海外 Z大学 | https://uni.edu/event | 案例 | 现场拍摄\n'
               '国内 X大学 | https://news.edu.cn/day | 案例 | 交流桌')
        trace=[{'tool_response':notes}]
        t=json.dumps(['国内','海外'])
        refs=sources(notes,trace,t)['refs']
        self.assertEqual([r['label'] for r in json.loads(refs)],['X大学','Z大学'])
        refs=sources(notes.splitlines()[0],trace,t)['refs']
        text=result('构想',refs=refs,net='yes',targets=t)['answer']
        self.assertIn('·指南',text)
        self.assertIn('海外',text)
        note='年报 | https://h5anli.com/year | 案例 | 配色'
        refs=sources(note,[{'tool_response':note}])['refs']
        self.assertIn('·解析',result('建议',refs=refs,net='yes')['answer'])

    def test_source_label_and_origin(self):
        note='原因：你指定的 | https://press.example/official/ | 原页 | 图形'
        trace=[{'tool_response':'{"results":[{"url":"https://press.example/official/","content":"图形"}]}'}]
        refs=json.loads(sources(note,trace)['refs'])
        self.assertEqual(refs[0]['label'],'press.example')
        self.assertEqual(refs[0]['kind'],'原页')
        for field in ('query','reasoning_content','llm_output','tool_input','final_answer'):
            self.assertEqual(sources(note,[{field:note}])['refs'],'[]')

    def test_render(self):
        tag=chr(96)*3
        answer=result('<think>占位符</think>正文\n'+tag+'plan_card\n{}\n'+tag)['answer']
        self.assertEqual(answer,'正文')
        out=result(proposal(),'ideas')['answer']
        self.assertEqual(out.count('｜'),3)
        self.assertNotIn('cards',out)


class Plan(unittest.TestCase):
    def setUp(self):
        self.catalog=ask('请生成一张海报',models=[{'id':'r1','supports_reference_image':True}],
            templates=[{'id':'t1'}],refs=[{'node_id':'ref1'}])['catalog']
        self.raw={'items':[{'title':'底图','prompt':'几何线条','route_type':'model',
            'route_id':'r1','purpose':'海报','route_reason':'方案探索',
            'aspect_ratio':'3:4','batch_size':6,'reference_node_ids':['ref1']}]}

    def get(self):
        return result(json.dumps(self.raw),'draft',self.catalog)['answer']

    def test_split(self):
        plan=json.loads(self.get().split('plan_card\n')[1].split('\n')[0])
        self.assertEqual(plan['status'],'draft')
        self.assertEqual(plan['executed_task_ids'],[])
        self.assertEqual([p['batch_size'] for p in plan['items']],[4,2])
        self.assertEqual([p['id'] for p in plan['items']],['item_1','item_2'])
        self.assertTrue(all(p['model_id']=='r1' and p['template_id'] is None for p in plan['items']))

    def test_reject_invalid(self):
        base=self.raw['items'][0]
        for k,v in [('route_id','unknown'),('reference_node_ids',['other']),('aspect_ratio','0:0'),
                    ('batch_size',0),('batch_size',True),('batch_size',2.4),('prompt','')]:
            self.raw['items']=[dict(base,**{k:v})]
            self.assertNotIn('plan_card',self.get(),(k,v))
            self.assertIn('尚未出图',self.get())
        self.raw['items']=[base]
        self.catalog=self.catalog.replace('true','false')
        self.assertNotIn('plan_card',self.get())

    def test_empty(self):
        no_model=result('留白、低饱和蓝绿色','empty')['answer']
        self.assertIn('尚未出图',no_model)
        self.assertNotIn('plan_card',no_model)


if __name__=='__main__':
    unittest.main(verbosity=2)

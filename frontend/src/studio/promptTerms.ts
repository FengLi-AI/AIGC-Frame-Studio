// A conservative guide for proofreading. These terms are clickable locations
// in the suggested text, not a semantic judgement or an automatic rewrite.
const terms =
  /\d+(?:\.\d+)?[ \t]*(?:毫米|厘米|像素|开尔文|米|人|位|枚|个|张|台|盏|K|mm|%|％)|\d+[ \t]*[:：∶][ \t]*\d+|[一二三四五六七八九十两]+[枚张套根幅盏位人个台]|[钴蔚冰湖深浅天亮暖冷]?[蓝橙金灰红绿黄白紫黑]色|(?:橡木|木材|木质|木纹|大理石|不锈钢|铝板|玻璃|亚克力|混凝土|金属|洞石|石材|黄铜|微水泥|格栅|树脂|拉丝铝|铝合金)|(?:不要|避免|禁止|不能出现|不得|不出现|无(?=文字|字样|人|标志|标识|水印|品牌|阴影|背景|反光|商标))[^，。；、\n]{1,14}/gi
const cleaned = (value: string) =>
  value.replace(/\s+/g, '').replace(/[：∶]/g, ':').replace(/％/g, '%').toLowerCase()

export function addedTerms(original: string, candidate: string) {
  const before = new Set((original.match(terms) ?? []).map(cleaned))
  const picked = new Set<string>()
  const added: { text: string; start: number }[] = []
  for (const match of candidate.matchAll(terms)) {
    const key = cleaned(match[0])
    if (before.has(key) || picked.has(key)) continue
    added.push({ text: match[0], start: match.index! })
    picked.add(key)
  }
  return added
}

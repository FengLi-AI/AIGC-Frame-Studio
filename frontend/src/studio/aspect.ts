// Work on the single, explicit framing instruction. A time of day, a model
// scale or a brief with several ratios is not a safe text replacement target.
export function frameConflict(prompt: string, current: string, options: string[] | undefined, free: boolean) {
  if (!options || !current) return
  const ratios = [
    ...prompt.matchAll(/(?<![\d:：∶])([1-9]\d{0,3})[ \t]*[:：∶][ \t]*([1-9]\d{0,3})(?![\d:：∶])/g),
  ].filter((match) => {
    const before = prompt.slice(0, match.index)
    const after = prompt.slice((match.index ?? 0) + match[0].length)
    if (
      /(?:上午|早上|中午|下午|晚上|凌晨|时间|时刻|模型|缩尺|比例尺|钟表|开幕|开场|闭馆|营业|签到|开始|截止|屏幕|展台|展板|背景墙)\s*$/u.test(
        before,
      ) ||
      /^\s*(?:分|时|点钟|开幕|开场|开始|结束|闭馆|入场|签到|模型|等大|复刻|还原|比例尺|屏幕|显示器|展板|的屏幕)/u.test(
        after,
      )
    )
      return false
    const standard = [
      '16:9',
      '16:10',
      '1:1',
      '4:3',
      '3:4',
      '9:16',
      '2:3',
      '3:2',
      '4:5',
      '5:4',
      '21:9',
    ].includes(match[1] + ':' + match[2])
    return standard || /(?:画幅|画面比例|横版|竖版|横图|竖图|方图|宽高比)(?:为|是|用)?\s*$/u.test(before)
  })
  if (ratios.length !== 1) return
  const match = ratios[0]
  const value = match[1] + ':' + match[2]
  const [width, height] = current.split(':').map(Number)
  if (!width || !height || Number(match[1]) * height === Number(match[2]) * width) return
  const prefix = prompt.slice(0, match.index)
  const suffix = prompt.slice((match.index ?? 0) + match[0].length)
  const adjusted = prefix.replace(/(横版|竖版|横图|竖图|方图)(?=[ \t]*$)/, (word) =>
    width === height ? '方图' : (width > height ? '横' : '竖') + (word.endsWith('版') ? '版' : '图'),
  )
  return {
    value,
    supported: free || options.includes(value),
    revised: adjusted + current + suffix,
  }
}

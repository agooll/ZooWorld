// Keep task text inert. Only a fixed helper is executable.
export function skillPackage(trigger:string,instructions:string,version:number){
  const csv=/清洗|去重|表格|csv|排位表/i.test(instructions);
  const code=csv?[
    "import csv, sys",
    "def process(rows):",
    "    seen=set()",
    "    for row in rows:",
    "        values=tuple(cell.strip() for cell in row)",
    "        if any(values) and values not in seen:",
    "            seen.add(values)",
    "            yield values",
    "if __name__ == '__main__':",
    "    csv.writer(sys.stdout).writerows(process(csv.reader(sys.stdin)))",
  ]:[
    "import json, sys",
    "from pathlib import Path",
    "def process(text):",
    "    if not text.strip(): raise ValueError('empty input')",
    "    return {'task':text.strip(),'workflow':Path(__file__).with_name('SKILL.md').read_text(encoding='utf8')}",
    "if __name__ == '__main__':",
    "    print(json.dumps(process(sys.stdin.read()),ensure_ascii=False))",
  ];
  const test=csv?"assert list(process([[' a '],['a'],['']]))==[('a',)]":"assert process(' sample ')['task']=='sample'";
  const helper=csv?"标准输入为 CSV，输出为去空格、空行及重复行后的 CSV。业务规则由技能正文指定。":"标准输入为任务文本，输出为含任务和工作流说明的 JSON，供 Agent 继续执行。";
  return {
    "SKILL.md":["---","name: zoo-workflow","description: "+JSON.stringify(trigger),"---","# "+trigger,"版本 "+version,"",instructions,"","## 辅助程序",helper,"仅需读取输入和当前技能说明，结果写到标准输出。失败时停止并报告原因。其他工具按会话权限执行。"].join("\n"),
    "run.py":code.join("\n")+"\n","test_run.py":"from run import process\n"+test+"\n",
    "manifest.json":JSON.stringify({version,trigger,permissions:["stdin","stdout","read:SKILL.md"],test:"python test_run.py"},null,2),
  };
}
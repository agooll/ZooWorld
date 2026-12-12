export const DEV_TEAM = [
  { name:"Lion", avatar:"🦁", title:"项目经理", instruction:"拆解需求，明确范围、风险、交付清单和逐项可验证的验收标准。", deps:[] },
  { name:"Owl", avatar:"🦉", title:"架构设计", instruction:"基于需求确定接口、数据契约、目录边界、错误处理和集成测试方案，明确双方可独立实现的约定。", deps:[1] },
  { name:"Fox", avatar:"🦊", title:"前端开发", instruction:"依据接口契约完成前端和前端测试。只修改前端负责的文件，列出变更、复现步骤和测试证据。", deps:[2], output:"frontend" },
  { name:"Wolf", avatar:"🐺", title:"后端开发", instruction:"依据接口契约完成后端和接口测试。只修改后端负责的文件，列出接口、变更与测试证据。", deps:[2], output:"backend" },
  { name:"Panda", avatar:"🐼", title:"集成测试", instruction:"在合并后的副本中执行前后端集成测试、异常路径与回归检查，报告命令、实际结果和未覆盖项。缺少证据时标记失败。", deps:[3,4], verdict:"测试通过" },
  { name:"Eagle", avatar:"🦅", title:"独立验收", instruction:"对照原始验收标准独立检查集成代码、变更和测试证据。逐项列出结论和风险，任意不满足或未核实都要标记失败。", deps:[1,5], verdict:"验收通过" },
] as const;

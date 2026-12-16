import {Worker} from "node:worker_threads";
import { spawn } from "node:child_process";
import { readdir, readFile, stat, realpath, writeFile } from "node:fs/promises";
import { join, relative, isAbsolute, basename } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createLocalEmbeddingClient,
  defaultVaultCachePath,
  denseCosine,
  fuseHybridVaultResults,
  hashChunkText,
  loadVaultEmbeddingCache,
  saveVaultEmbeddingCache,
} from "./semantic-vault.mjs";

function terms(text) {
  const words = text.toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/g) ?? [];
  return words.flatMap(word => /^[\u3400-\u9fff]/.test(word) && word.length > 1
    ? Array.from({length: word.length - 1}, (_, i) => word.slice(i, i+2)) : [word]);
}
// Local term-frequency vectors complement phrase hits with partial-word matches.
function vector(text) {
  const counts=new Map();
  const tokens=terms(text);
  for(const token of tokens){
    counts.set(token,(counts.get(token)??0)+1);
    if(token.length===2 && /[\u3400-\u9fff]/.test(token))for(const ch of token)counts.set(ch,(counts.get(ch)??0)+.2);
  }
  let sum=0;
  for(const [key,count] of counts){const value=Math.log1p(count);sum+=value*value;counts.set(key,value);}
  const length=Math.sqrt(sum)||1;
  return new Map([...counts].map(([key,value])=>[key,value/length]));
}
export class Vault {
  entries = new Map();
  denseVectors = new Map();
  denseModel = "";
  cacheLoaded = false;
  constructor(root, options = {}) {
    this.root = root;
    this.embedder = options.embedder ?? createLocalEmbeddingClient();
    this.cachePath = options.cachePath === null ? null : (options.cachePath ?? defaultVaultCachePath(root));
  }
  async refresh() {
    if (this.current) return this.current;
    this.current = this.scan().finally(() => { this.current = null; });
    return this.current;
  }
  async scan() {
    const next = new Map();
    let size = 0, skipped = 0, changed = 0;
    const walk = async (dir, depth) => {
      for (const entry of await readdir(dir, {withFileTypes:true})) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const path = join(dir,entry.name);
        if (entry.isDirectory() && depth < 16) { await walk(path, depth+1); continue; }
        if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
        const key = relative(this.root, await realpath(path));
        if (key.startsWith("..") || isAbsolute(key)) continue;
        const info = await stat(path);
        if (info.size > 1048576 || size + info.size > 16000000 || next.size >= 5000) { skipped++; continue; }
        size += info.size;
        const old = this.entries.get(key);
        if (old?.stamp === info.mtimeMs && old.size === info.size) { next.set(key,old); continue; }
        const text = await readFile(path,"utf8");
        const chunks = [];
        for (let i=0;i<text.length;i+=600) {
          const chunk=text.slice(i,i+720);
          chunks.push({text:chunk,embedding:vector(chunk),hash:hashChunkText(chunk)});
        }
        next.set(key,{stamp:info.mtimeMs,size:info.size,chunks});
        changed++;
      }
    };
    await walk(this.root,0);
    this.entries = next;
    return { count:next.size, changed, skipped };
  }
  lexicalSearch(query, limit = 6) {
    const keys = [...new Set(terms(query))].slice(0,32);
    if (!keys.length) return [];
    const queryVector=vector(query);
    const matches = [], df = keys.map(()=>0);
    let n = 0;
    for (const [name,doc] of this.entries) for (const [i,{text,embedding}] of doc.chunks.entries()) {
      let cosine=0;for(const [term,value] of queryVector)cosine+=value*(embedding.get(term)??0);
      n++;
      const line = (name+" "+text).toLowerCase();
      const freq = keys.map((key,j) => { const f = line.split(key).length-1; if(f) df[j]++; return f; });
      if (freq.some(Boolean) || cosine>.12) matches.push({ id:`${name}#${i}`, name, text, offset:i*600, freq, cosine });
    }
    return matches.map(({freq,...item})=>({...item,mode:"lexical",score:3*item.cosine+freq.reduce((s,f,j)=>s + Math.log(1+(n-df[j]+.5)/(df[j]+.5))*f*2.2/(f+1.2*(.25+.75*item.text.length/600)),0)}))
      .sort((a,b)=>b.score-a.score).slice(0,limit);
  }
  search(query) {
    return this.lexicalSearch(query, 6).map(({id: _id, ...rest}) => rest);
  }
  async searchHybrid(query, options = {}) {
    const clean = String(query ?? "").trim();
    if (!clean) return [];
    const lexicalPool = this.lexicalSearch(clean, 24);
    if (!this.embedder) return lexicalPool.slice(0, 6).map(({id: _id, ...rest}) => rest);

    if (!this.cacheLoaded && this.cachePath) {
      this.cacheLoaded = true;
      const loaded = await loadVaultEmbeddingCache(this.cachePath);
      if (loaded.model && loaded.vectors.size > 0) {
        this.denseModel = loaded.model;
        this.denseVectors = loaded.vectors;
      }
    }

    const queryEmbedded = await this.embedder.embed([clean]);
    if (!queryEmbedded || queryEmbedded.vectors.length !== 1) {
      return lexicalPool.slice(0, 6).map(({id: _id, ...rest}) => rest);
    }
    if (this.denseModel && this.denseModel !== queryEmbedded.model) {
      this.denseVectors.clear();
    }
    this.denseModel = queryEmbedded.model;
    const queryDense = queryEmbedded.vectors[0];

    const allChunks = [];
    const missingChunks = [];
    for (const [name, doc] of this.entries) {
      for (const [i, chunk] of doc.chunks.entries()) {
        const entry = { id: `${name}#${i}`, name, text: chunk.text, offset: i * 600, hash: chunk.hash };
        allChunks.push(entry);
        if (!this.denseVectors.has(chunk.hash)) missingChunks.push(entry);
      }
    }

    const maxNewPerQuery = options.maxEmbedPerQuery ?? 64;
    const toEmbed = missingChunks.slice(0, maxNewPerQuery);
    let cacheDirty = false;
    for (let i = 0; i < toEmbed.length; i += 16) {
      const batch = toEmbed.slice(i, i + 16);
      const batchRes = await this.embedder.embed(batch.map((c) => `${c.name}\n${c.text}`));
      if (!batchRes || batchRes.vectors.length !== batch.length) break;
      for (let j = 0; j < batch.length; j += 1) {
        this.denseVectors.set(batch[j].hash, batchRes.vectors[j]);
        cacheDirty = true;
      }
    }
    if (cacheDirty && this.cachePath) {
      await saveVaultEmbeddingCache(this.cachePath, this.denseModel, this.denseVectors);
    }

    const querySparse = vector(clean);
    const denseCandidates = [];
    for (const chunk of allChunks) {
      const vec = this.denseVectors.get(chunk.hash);
      if (!vec || vec.length !== queryDense.length) continue;
      const dCos = denseCosine(queryDense, vec);
      if (dCos <= 0) continue;
      let sCos = 0;
      const docChunk = this.entries.get(chunk.name)?.chunks[chunk.offset / 600];
      if (docChunk) {
        for (const [term, value] of querySparse) sCos += value * (docChunk.embedding.get(term) ?? 0);
      }
      denseCandidates.push({
        id: chunk.id,
        name: chunk.name,
        text: chunk.text,
        offset: chunk.offset,
        cosine: sCos,
        denseCosine: dCos,
      });
    }
    denseCandidates.sort((a, b) => b.denseCosine - a.denseCosine);
    return fuseHybridVaultResults(lexicalPool, denseCandidates.slice(0, 32), {
      limit: options.limit ?? 6,
      minDenseCosine: options.minDenseCosine ?? 0.28,
    });
  }
}

function run(command,args,timeout=30000) {
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{windowsHide:true,stdio:["ignore","pipe","pipe"]});
    let result="", stopped="";
    const timer=setTimeout(()=>{stopped="运行超时";child.kill();},timeout);
    for(const stream of [child.stdout,child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data",s=>{result+=s;if(result.length>64000){stopped="输出过长";child.kill();}});
    }
    child.on("error",err=>{clearTimeout(timer);reject(err);});
    child.on("close",code=>{clearTimeout(timer);if(stopped||code)reject(Error(stopped||result.slice(-800)||"运行失败"));else resolve(result);});
  });
}
export function containerArgs(lang, code, name) {
  if (!["python","javascript"].includes(lang)||typeof code!=="string"||!code.trim()||code.length>12000) throw Error("请选择运行语言并输入 1–12000 字符代码");
  return ["run","--rm","--name",name,"--pull=never","--network=none","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
    "--memory=256m","--cpus=1","--pids-limit=48","--user=65534:65534","--tmpfs=/tmp:rw,noexec,nosuid,size=32m",
    ...(lang==="python"?["python:3.12-alpine","python","-I","-c",code]:["node:22-alpine","node","-e",code])];
}
const windowsScript = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process | Where-Object {$_.MainWindowHandle -ne 0} | Select-Object Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress';
export function installWorkbench({ipcMain, trustedSender, dialog, getMode, Notification}) {
  let vault, busy=false, watcher;
  const confirm=async message=>(await dialog.showMessageBox({type:"question",message,buttons:["取消","继续"],defaultId:0,cancelId:0})).response===1;
  ipcMain.handle("aster:workbench",async(event,action,input={})=>{
    trustedSender(event,true);
    if(getMode()!=="local") throw Error("请使用桌面本地模式");
    if(action==="notify"){
      if(Notification.isSupported()) new Notification({title:"Zoo World",body:String(input.text).slice(0,120)}).show();
      return;
    }
    if(action==="readDocument"){
      const source=input.file;
      if(!(source?.bytes instanceof Uint8Array)||source.bytes.length>4194304 || typeof source.name!=="string" || typeof source.mimeType!=="string")throw Error("文件无效或超过 4 MB");
      const worker=new Worker(new URL("../../dist-desktop/c-tools/documents.mjs",import.meta.url),{
        workerData:{tool:"document_read",args:{source:source.name},source},resourceLimits:{maxOldGenerationSizeMb:320}
      });
      let timer;
      try{return await new Promise((resolve,reject)=>{
        timer=setTimeout(()=>reject(Error("读取超时")),30000);
        worker.once("message",r=>r.error?reject(Error(r.error)):resolve(r.text.slice(0,500000)));
        worker.once("error",reject);
        worker.once("exit",()=>reject(Error("读取中断")));
      });}finally{clearTimeout(timer);await worker.terminate();}
    }
    if(action==="vault"){
      const r=await dialog.showOpenDialog({title:"选择要检索的 Obsidian 知识库或笔记目录",properties:["openDirectory"]});
      if(r.canceled) return null;
      const next=new Vault(await realpath(r.filePaths[0]));
      const stats=await next.refresh();
      clearInterval(watcher);vault=next;
      watcher=setInterval(()=>vault.refresh().catch(()=>{}),120000);watcher.unref();
      return {name:basename(next.root),...stats};
    }
    if(action==="search"){
      if(!vault) throw Error("请先选择本地知识库");
      await vault.refresh();
      return vault.searchHybrid(String(input.query).slice(0,300));
    }
    if(action==="note"){
      if(typeof input.text!=="string"||!input.text.trim()||input.text.length>200000) throw Error("笔记内容为空或过长");
      const r=await dialog.showSaveDialog({title:"另存为 Obsidian 笔记",defaultPath:join(vault?.root??"","ZooWorld-"+Date.now()+".md"),filters:[{name:"Markdown",extensions:["md"]}]});
      if(r.canceled)return null;
      if(!/\.md$/i.test(r.filePath))throw Error("只允许 Markdown 文件");
      await writeFile(r.filePath,input.text,{flag:"wx",encoding:"utf8"});
      return basename(r.filePath);
    }
    if(action==="windows" && process.platform==="win32"){
      const result=await run("powershell.exe",["-NoProfile","-NonInteractive","-Command",windowsScript]);
      return [JSON.parse(result||"[]")].flat();
    }
    if(action==="inspect" && process.platform==="win32" && Number.isSafeInteger(input.id) && input.id>0){
      const list=[JSON.parse(await run("powershell.exe",["-NoProfile","-NonInteractive","-Command",windowsScript])||"[]")].flat();
      const target=list.find(x=>x.Id===input.id);
      if(!target||!await confirm("读取此窗口前 80 个可见控件的名称？内容只放入工作台草稿。\n"+target.MainWindowTitle))return "";
      const script=[
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
        "Add-Type -AssemblyName UIAutomationClient",
        "$p=Get-Process -Id "+input.id,
        "$root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)",
        "$nodes=$root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)",
        "$nodes | Where-Object {-not $_.Current.IsPassword -and -not $_.Current.IsOffscreen -and $_.Current.Name} | Select-Object -First 80 | ForEach-Object {$_.Current.ControlType.ProgrammaticName+' '+$_.Current.Name}"
      ].join("; ");
      return run("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],10000);
    }
    if(action==="focus" && process.platform==="win32" && Number.isSafeInteger(input.id)&&input.id>0){
      const list=[JSON.parse(await run("powershell.exe",["-NoProfile","-NonInteractive","-Command",windowsScript])||"[]")].flat();
      const target=list.find(x=>x.Id===input.id);
      if(!target||!await confirm("切换到 "+target.MainWindowTitle+"？"))return false;
      return (await run("powershell.exe",["-NoProfile","-NonInteractive","-Command","(New-Object -ComObject WScript.Shell).AppActivate("+input.id+")"])).trim()==="True";
    }
    if(action==="run"){
      if(busy) throw Error("已有代码在运行");
      const name="zoo-"+randomUUID(), args=containerArgs(input.lang,input.code,name);
      busy=true;
      try {
        if(!await confirm("在无网络的 Docker 容器中执行以下代码？\n"+input.code.slice(0,500)))return "已取消";
        await run("docker",["version","--format","{{.Server.Version}}"]).catch(()=>{throw Error("请安装并启动 Docker Desktop");});
        const image=args[args.length-4];
        try { await run("docker",["image","inspect",image,"--format","{{.Id}}"]); }
        catch { if(!await confirm("下载运行镜像 "+image+"？"))return "已取消";await run("docker",["pull",image],180000); }
        const deps=name+"-deps";
        const volume=deps+"-data";
        const withPackages=input.packages===true;
        try {
          if(withPackages) {
            const py=input.lang==="python";
            const packages=py?["openpyxl==3.1.5","requests==2.32.5"]:["lodash@4.17.21","csv-parse@5.6.0"];
            if(!await confirm("在临时容器下载以下依赖，安装后断网运行。\n"+packages.join(", ")))return "已取消";
            await run("docker",["volume","create",volume]);
            await run("docker",["run","--name",deps,"--rm","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges","--memory=384m","--pids-limit=64","--tmpfs=/tmp:rw,size=128m","-e","HOME=/tmp","-v",volume+":/deps",image,
              ...(py?["python","-m","pip","install","--disable-pip-version-check","--only-binary=:all:","--target=/deps",...packages]:["npm","install","--ignore-scripts","--no-fund","--no-audit","--prefix=/deps",...packages])],120000);
            args.splice(args.length-4,0,"-v",volume+":/deps:ro","-w","/deps");
            if(py)args[args.length-1]="import sys; sys.path.insert(0, '/deps')\n"+input.code;
          }
          return await run("docker",args);
        } finally {
          await run("docker",["rm","-f",name],5000).catch(()=>{});
          if(withPackages){
            await run("docker",["rm","-f",deps],5000).catch(()=>{});
            await run("docker",["volume","rm",volume],5000).catch(()=>{});
          }
        }
      } finally { busy=false; }
    }
    throw Error("当前环境不支持此操作");
  });
}

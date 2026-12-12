import Excel from "exceljs";
import { summarize } from "./workbench";

self.onmessage=async(e:MessageEvent<{bytes?:ArrayBuffer;data?:ReturnType<typeof summarize>}>)=>{
  try {
    const book=new Excel.Workbook();
    if(e.data.bytes){
      // Check the declared ZIP expansion before ExcelJS allocates worksheet objects.
      const bytes=e.data.bytes;
      const view=new DataView(bytes);
      let end=view.byteLength-22;
      while(end>=0 && view.getUint32(end,true)!==0x06054b50)end--;
      if(end<0)throw Error("不是有效的 Excel 文件");
      let pos=view.getUint32(end+16,true),total=0;
      const count=view.getUint16(end+10,true);
      if(count>512)throw Error("工作簿包含过多文件");
      for(let i=0;i<count;i++){
        if(pos+46>end||view.getUint32(pos,true)!==0x02014b50)throw Error("压缩目录损坏");
        total+=view.getUint32(pos+24,true);
        if(total>16777216)throw Error("工作簿解压后超过 16 MB");
        pos+=46+view.getUint16(pos+28,true)+view.getUint16(pos+30,true)+view.getUint16(pos+32,true);
      }
      await book.xlsx.load(bytes);
      const sheet=book.worksheets[0];
      if(!sheet||sheet.rowCount>10000||sheet.columnCount>256||sheet.rowCount*sheet.columnCount>250000)throw Error("请使用不超过 1 万行、256 列、25 万个单元格的表格");
      const rows:string[][]=[];
      const width=sheet.columnCount;
      sheet.eachRow(row=>rows.push(Array.from({length:width},(_,i)=>row.getCell(i+1).text)));
      self.postMessage({result:summarize(rows)});
    }else if(e.data.data){
      const data=e.data.data;
      book.addWorksheet("清洗结果").addRows([data.header,...data.rows]);
      book.addWorksheet("统计").addRows(data.report.split("\n").map(x=>x.split("\t")));
      self.postMessage({result:await book.xlsx.writeBuffer()});
    }
  }catch(err){self.postMessage({error:err instanceof Error?err.message:String(err)});}
};

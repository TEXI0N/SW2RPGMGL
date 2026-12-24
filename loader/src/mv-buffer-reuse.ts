/**
 * MV (PIXI v4): graphics buffers keep the size they once had.
 *
 * PIXI compares an upload with the size of the last one instead of the size of the buffer. All sprite batches go
 * through one buffer, so a large batch after a small one made the driver allocate it anew, several times per
 * frame; on the Switch some of those calls took 60-80 ms.
 */
import { normalizedSource } from './stock-source';

const STOCK_UPLOAD =
  'function(data,offset,dontBind){if(!dontBind)this.bind();gl=this.gl;data=data||this.data;offset=offset||0;' +
  'if(this.data.byteLength>=data.byteLength){gl.bufferSubData(this.type,offset,data);}' +
  'else{gl.bufferData(this.type,data,this.drawType);}this.data=data;}';

export function installMvBufferReuse(runtime: Record<string, any>, log?: (msg: string) => void): boolean {
  const proto = runtime.PIXI?.glCore?.GLBuffer?.prototype;
  if (!proto || proto.__drReuse || normalizedSource(proto.upload) !== STOCK_UPLOAD) return false;
  proto.__drReuse = true;
  proto.upload = function (this: any, data: any, offset?: number, dontBind?: boolean): void {
    if (!dontBind) this.bind();
    const gl = this.gl;
    data = data || this.data;
    const size = data.byteLength;
    if (Math.max(this.__drSize || 0, this.data.byteLength) >= size) {
      gl.bufferSubData(this.type, offset || 0, data);
    } else {
      gl.bufferData(this.type, data, this.drawType);
      this.__drSize = size;
    }
    this.data = data;
  };
  log?.('[compat] graphics buffers keep their size between uploads');
  return true;
}

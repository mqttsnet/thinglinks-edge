import { MODBUS_MAX_REGISTER_RANGE, MODBUS_READ_BATCH_SIZE } from './read-limits.ts';
import { t } from '../../../../i18n/index.ts';

/** Configuration guidance only; it never implies that a connection was tested. */
export function reviewModbusConnection(values: Record<string, unknown>) {
  const notices: {code:'loopback'|'slow-polling'|'invalid-range'; message:string}[]=[];
  const host=typeof values.host==='string'?values.host.trim():'';
  const port=typeof values.port==='number'?values.port:502;
  const endpoint=host?`${host.includes(':')&&!host.startsWith('[')?`[${host}]`:host}:${port}`:'';
  if(/^(localhost\.?|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i.test(host)) {
    notices.push({code:'loopback',message:t('protocols.modbus.review.loopback')});
  }
  const timeout=typeof values.clientTimeout==='number'?values.clientTimeout:2000;
  const readBatches = typeof values.quantity === 'number' && Number.isSafeInteger(values.quantity) && values.quantity > 0 && values.quantity <= MODBUS_MAX_REGISTER_RANGE ? Math.ceil(values.quantity / MODBUS_READ_BATCH_SIZE) : 1;
  if(typeof values.interval==='number'&&values.interval>0&&timeout*readBatches>=values.interval*1000) {
    notices.push({code:'slow-polling',message:t('protocols.modbus.review.slowPolling')});
  }
  const start=values.address,quantity=values.quantity;
  const functionCode=values.registerType==='HoldingRegister'?3:values.registerType==='InputRegister'?4:undefined;
  let range: {start:number;end:number;quantity:number;functionCode:3|4;reference?:string}|undefined;
  if(typeof start==='number'&&typeof quantity==='number'&&Number.isSafeInteger(start)&&Number.isSafeInteger(quantity)
    &&start>=0&&quantity>=1&&quantity<=MODBUS_MAX_REGISTER_RANGE&&start+quantity<=65536&&functionCode) {
    const end=start+quantity-1;
    range={start,end,quantity,functionCode};
    if(end<=9998){const base=functionCode===3?40001:30001;range.reference=`${base+start}–${base+end}`;}
  }else if(start!==undefined&&quantity!==undefined) {
    notices.push({code:'invalid-range',message:t('protocols.modbus.review.invalidRange',{max:MODBUS_MAX_REGISTER_RANGE,batch:MODBUS_READ_BATCH_SIZE})});
  }
  return {endpoint,range,notices,batchCount:range?Math.ceil(range.quantity/MODBUS_READ_BATCH_SIZE):0};
}

import type { ModbusPointPlan } from './modbus-point-plan.ts';

export interface ModbusPointDecodedGroup {
  groupIndex: number;
  services: { serviceCode: string; values: Record<string, number | boolean> }[];
  readings: { pointIndex: number; rawValue: number | boolean; value: number | boolean }[];
}

/** Kept self-contained so the same decoder executes in Manager diagnostics and native Function VMs. */
export function decodeModbusPointGroup(plan: ModbusPointPlan, groupIndex: number, blocks: unknown): ModbusPointDecodedGroup {
  const group = plan.groups[groupIndex];
  if (!Number.isSafeInteger(groupIndex) || !group) throw new Error('采集分组不存在');
  if (!Array.isArray(blocks) || blocks.length !== group.blocks.length) throw new Error('分组响应不完整');
  const services = new Map<string, Record<string, number | boolean>>();
  const readings: ModbusPointDecodedGroup['readings'] = [];
  // Shortest decimal with the same float32 (23.45, not 23.450000762939453); inlined because this function is serialized into Node-RED.
  const float32 = (value: number) => { for (let digits = 1; digits <= 9; digits++) { const text = Number(value.toPrecision(digits)); if (Math.fround(text) === value) return text; } return value; };
  for (const block of group.blocks) {
    const values = blocks[block.index], bits = group.fc <= 2;
    if (!Array.isArray(values) || values.length < block.quantity
      || values.length > (bits ? Math.ceil(block.quantity / 8) * 8 : block.quantity)
      || values.some(value => bits ? ![true, false, 0, 1].includes(value) : !Number.isInteger(value) || value < 0 || value > 65535)) {
      throw new Error('读取块响应长度或数值无效');
    }
    const buffer = bits ? null : Buffer.alloc(values.length * 2);
    if (buffer) values.forEach((value, index) => buffer.writeUInt16BE(value, index * 2));
    for (const pointIndex of block.pointIndexes) {
      const point = plan.points[pointIndex]!;
      const offset = point.address - block.address;
      if (offset < 0 || offset + point.width > block.quantity) throw new Error('点位超出读取块响应范围');
      let rawValue: number | boolean;
      if (bits) rawValue = Boolean(values[offset]);
      else {
        const byteOffset = offset * 2;
        const readers: Record<string, () => number> = {
          uint16be: () => buffer!.readUInt16BE(byteOffset), uint16le: () => buffer!.readUInt16LE(byteOffset),
          int16be: () => buffer!.readInt16BE(byteOffset), int16le: () => buffer!.readInt16LE(byteOffset),
          uint32be: () => buffer!.readUInt32BE(byteOffset), uint32le: () => buffer!.readUInt32LE(byteOffset),
          int32be: () => buffer!.readInt32BE(byteOffset), int32le: () => buffer!.readInt32LE(byteOffset),
          float32be: () => float32(buffer!.readFloatBE(byteOffset)), float32le: () => float32(buffer!.readFloatLE(byteOffset)),
          float32swap: () => float32(Buffer.from([buffer![byteOffset + 2]!, buffer![byteOffset + 3]!, buffer![byteOffset]!, buffer![byteOffset + 1]!]).readFloatBE(0)),
        };
        const read = readers[point.dataType];
        if (!read) throw new Error('寄存器解码类型无效');
        rawValue = read();
      }
      let value = typeof rawValue === 'number' ? rawValue * point.scale + point.offset : rawValue;
      // Scaling such as 0.1 leaves binary tails (23.700000000000003); 15 significant digits restore the decimal result.
      if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value) && (point.scale !== 1 || point.offset !== 0)) value = Number(value.toPrecision(15));
      if (typeof rawValue === 'number' && (!Number.isFinite(rawValue) || !Number.isFinite(value)
        || Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error('点位换算结果须为有限且安全的数值');
      if (!services.has(point.serviceCode)) services.set(point.serviceCode, {});
      const output = services.get(point.serviceCode)!;
      if (Object.prototype.hasOwnProperty.call(output, point.property)) throw new Error('分组属性编码重复');
      output[point.property] = value;
      readings.push({ pointIndex, rawValue, value });
    }
  }
  return { groupIndex, services: Array.from(services, ([serviceCode, values]) => ({ serviceCode, values })), readings };
}

export function modbusPointTransformScript(plan: ModbusPointPlan, nodeId: string): string {
  return `const plan=${JSON.stringify(plan)};
const decodeModbusPointGroup=${decodeModbusPointGroup.toString()};
try {
 const result=decodeModbusPointGroup(plan,msg.payload&&msg.payload.groupIndex,msg.payload&&msg.payload.blocks);
 const groups=result.services;if(!groups.length)throw new Error('采集分组未包含有效点位');
 delete msg._tleServices;
 if(groups.length>1)msg._tleServices=groups;
 msg.payload=groups[0].values;msg.serviceId=groups[0].serviceCode;msg.nodeId=${JSON.stringify(nodeId)};
 return msg;
} catch(error){node.error('Modbus 点表解析失败：'+error.message,msg);return null;}`;
}

/** 后端文字的英文译文，只在英文界面按需加载。新增后端提示时在对应文件补一条，漏译由 server-text.coverage.test.ts 检查 */
import type { ServerTextDictionary } from '../../../server-text.ts';
import templates from './templates.ts';
import flows from './flows.ts';
import diagnosis from './diagnosis.ts';
import instances from './instances.ts';
import platform from './platform.ts';

const texts: ServerTextDictionary = { ...templates, ...flows, ...diagnosis, ...instances, ...platform };
export default texts;

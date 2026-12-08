/**
 * 带格式的译文：词典里写 `{name}` 占位，模板里用同名插槽填加粗、代码、链接。
 *
 *   词典：setupDeadline: '请在 {minutes} 分钟内完成。'
 *   模板：<I18nText k="login.setupDeadline"><template #minutes><b>{{ left }}</b></template></I18nText>
 *
 * 这样译者能整句调整语序，不必把一句话拆成几段拼。没有插槽的占位用 `params` 填，
 * 两者都没有就原样保留，方便一眼看出漏填。
 */
import { defineComponent, h, type PropType, type VNodeArrayChildren } from 'vue';
import type { Params } from './core.ts';
import { t, type Key } from './index.ts';

const PLACEHOLDER = /\{(\w+)\}/g;

export default defineComponent({
  name: 'I18nText',
  props: {
    k: { type: String as PropType<Key>, required: true },
    params: { type: Object as PropType<Params>, default: undefined },
    /** 需要外层元素时给标签名；默认不包裹 */
    tag: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    return () => {
      const template = t(props.k);
      const children: VNodeArrayChildren = [];
      let last = 0;
      for (const match of template.matchAll(PLACEHOLDER)) {
        const [whole, name] = match as unknown as [string, string];
        const at = match.index ?? 0;
        if (at > last) children.push(template.slice(last, at));
        const slot = slots[name];
        if (slot) children.push(...slot());
        else if (props.params && Object.prototype.hasOwnProperty.call(props.params, name)) children.push(String(props.params[name]));
        else children.push(whole);
        last = at + whole.length;
      }
      if (last < template.length) children.push(template.slice(last));
      return props.tag ? h(props.tag, children) : children;
    };
  },
});

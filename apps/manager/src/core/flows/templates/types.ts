import type { FlowNode } from '../types.ts';
import type { NodeRequirement } from '../../protocols/types.ts';
export type { NodeRequirement } from '../../protocols/types.ts';

/** Declarative data only. Recipe builders never execute parameter expressions. */
export interface TemplateParameter {
  /** Text identities such as OPC UA string NodeIds may contain significant spaces. */
  preserveWhitespace?: boolean;
  /** Current capability restriction; an enabled legacy boolean may only be turned off. */
  disabledReason?: string;
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'boolean' | 'table';
  required?: boolean;
  default?: unknown;
  description?: string;
  min?: number;
  max?: number;
  options?: { label: string; value: string | number }[];
  columns?: TemplateParameter[];
  group?: 'device' | 'cloud' | 'points' | 'commands' | 'advanced';
  visibleWhen?: { key: string; value: string | number | boolean };
}

export interface TemplateRecipe {
  id: string;
  name: string;
  description: string;
  category: string;
  protocols: string[];
  revision: string;
  requirements: NodeRequirement[];
  parameters: TemplateParameter[];
  notes: string[];
  /** Only for disabled catalogue examples; never applied to configured renders. */
  previewParameters?: Record<string, unknown>;
  /** Explicitly enable a separately delivered controller while preserving legacy recipe limits. */
  controlSupported?: boolean;
  /** Present when the recipe's own read state machine can run once as a pre-deployment trial read. */
  trial?: TemplateTrial;
  build(parameters: Record<string, unknown>): FlowNode[];
}

/**
 * How a native read state machine runs once outside its deployed flow. The trial keeps the client
 * function and its transport nodes, triggers one poll and collects the `{raw_N: value}` samples the
 * client would hand to the decode node.
 */
export interface TemplateTrial {
  /** Function node id of the read state machine. Its second output carries samples. */
  client: string;
  /** Boolean message property that starts one poll. */
  poll: string;
  /**
   * round: one poll reads every point, then the client sets a green or yellow dot status.
   * stream: a persistent link delivers values; every poll snapshots the latest ones.
   */
  mode: 'round' | 'stream';
  /** Longest one read can take with these validated parameters, from the plan the flow uses. */
  budgetMs(parameters: Record<string, unknown>): number;
}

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
export interface TemplateClientTrial {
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

/**
 * A request that runs through a short chain of nodes (a component node and the function that tidies
 * its answer). The trial copies the chain, sends one message into `entry` and reads the first message
 * `output` would hand to the decode node; the decode node's source paths pick the values from it.
 */
export interface TemplateChainTrial {
  mode: 'chain';
  /** Node that receives the trigger message. */
  entry: string;
  /** Every node of the chain, entry included. Other wiring stays out of the trial. */
  nodes: string[];
  /** Node whose first output goes to the decode node. Its other outputs are dropped. */
  output: string;
  /** Up to two chain nodes besides entry whose errors end the read or name failed points. */
  errors: string[];
  /** Error text naming one failed point: group 1 is the reason, group 2 the point source. */
  pointError?: string;
  /** Shown for a point the complete answer does not contain. */
  missing: string;
  budgetMs(parameters: Record<string, unknown>): number;
}

/**
 * A device that sends on its own (MQTT publish, TCP or UDP push). The trial copies the receiving nodes,
 * waits for the first message they would hand to the decode node and decodes every point from it
 * separately, so one bad point does not hide the others.
 */
export interface TemplateListenTrial {
  mode: 'listen';
  /** Receiving node. Its status shows whether a link is up: a green dot, or a TCP server's connect event. */
  entry: string;
  /** Nodes to copy when the rendered flow has them, entry included; their wires to `decode` go to the controller. */
  nodes: string[];
  /** Property values the copies use instead of the template's, by node id (a blank MQTT client id). */
  overrides?: Record<string, Record<string, unknown>>;
  /** Shown when the link was up (or there is none) but nothing arrived within the window. */
  silent(parameters: Record<string, unknown>): string;
  /** For transports with a link: the failure when it never came up within the window. */
  unlinked?(parameters: Record<string, unknown>): { code: 'CONNECT_FAILED' | 'READ_TIMEOUT'; detail: string };
  /** The listen window; the read ends at the first message. */
  budgetMs(parameters: Record<string, unknown>): number;
}

export type TemplateTrial = TemplateClientTrial | TemplateChainTrial | TemplateListenTrial;

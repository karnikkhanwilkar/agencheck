export interface Expected {
  task_completed?: boolean;
  status?: "success" | "error";
  output?: unknown;
  output_contains?: string | string[];
  output_not_contains?: string | string[];
  output_matches?: string;
  required_tools?: string[];
  forbidden_tools?: string[];
  tool_order?: string[];
  tool_arguments?: Record<string, Record<string, unknown>>;
  max_latency_ms?: number;
  max_tokens?: number;
  max_cost_usd?: number;
  reference?: string;
  rubric?: string;
  [key: string]: unknown;
}

export interface EvalCase {
  id: string;
  input: unknown;
  context?: Record<string, unknown>;
  expected?: Expected;
  tags?: string[];
  metrics?: string[];
  metadata?: Record<string, unknown>;
}

export interface DatasetRef {
  id: string;
  path?: string;
  hash: string;
  version?: string;
  format: "json" | "jsonl" | "inline";
}

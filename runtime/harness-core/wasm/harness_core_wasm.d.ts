/* tslint:disable */
/* eslint-disable */

export function classify_job_recovery(input_json: string): string;

export function decide_round(input_json: string): string;

export function evaluate_compact(input_json: string): string;

export function plan_round_lanes(input_json: string): string;

export function project_round_facts(input_json: string): string;

export function step_session(input_json: string): string;

export function validate_ui_slot(input_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly classify_job_recovery: (a: number, b: number) => [number, number];
    readonly decide_round: (a: number, b: number) => [number, number];
    readonly evaluate_compact: (a: number, b: number) => [number, number];
    readonly plan_round_lanes: (a: number, b: number) => [number, number];
    readonly project_round_facts: (a: number, b: number) => [number, number];
    readonly step_session: (a: number, b: number) => [number, number];
    readonly validate_ui_slot: (a: number, b: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

/* tslint:disable */
/* eslint-disable */

export class LaneSchedulerHandle {
    free(): void;
    [Symbol.dispose](): void;
    acquire_json(call_json: string): string;
    is_tainted_json(call_json: string): boolean;
    constructor();
    record_outcome(index: number, failed: boolean): void;
}

export class SessionEngine {
    free(): void;
    [Symbol.dispose](): void;
    has_turn(turn_id: string): boolean;
    is_admission_held(): boolean;
    constructor(initial_state_json: string);
    phase(): string;
    revision(): number;
    snapshot_json(): string;
    step_json(event_json: string): string;
}

export class WireStreamNormalizer {
    free(): void;
    [Symbol.dispose](): void;
    finish_json(finish_reason?: string | null): string;
    ingest_chunk_json(delta: string): string;
    constructor(config_json: string);
}

export function analyze_shell_command_json(command: string): string;

export function check_path_access_json(path: string, write: boolean): string;

export function classify_job_recovery(input_json: string): string;

export function decide_round(input_json: string): string;

export function evaluate_compact(input_json: string): string;

export function is_read_only_shell_command(command: string): boolean;

export function normalize_wire_message_json(content: string, config_json: string, finish_reason?: string | null): string;

export function plan_round_lanes(input_json: string): string;

export function project_round_facts(input_json: string): string;

export function step_session(input_json: string): string;

export function validate_ui_slot(input_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_laneschedulerhandle_free: (a: number, b: number) => void;
    readonly __wbg_sessionengine_free: (a: number, b: number) => void;
    readonly __wbg_wirestreamnormalizer_free: (a: number, b: number) => void;
    readonly analyze_shell_command_json: (a: number, b: number) => [number, number];
    readonly check_path_access_json: (a: number, b: number, c: number) => [number, number];
    readonly classify_job_recovery: (a: number, b: number) => [number, number];
    readonly decide_round: (a: number, b: number) => [number, number];
    readonly evaluate_compact: (a: number, b: number) => [number, number];
    readonly is_read_only_shell_command: (a: number, b: number) => number;
    readonly laneschedulerhandle_acquire_json: (a: number, b: number, c: number) => [number, number];
    readonly laneschedulerhandle_is_tainted_json: (a: number, b: number, c: number) => number;
    readonly laneschedulerhandle_new: () => number;
    readonly laneschedulerhandle_record_outcome: (a: number, b: number, c: number) => void;
    readonly normalize_wire_message_json: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly plan_round_lanes: (a: number, b: number) => [number, number];
    readonly project_round_facts: (a: number, b: number) => [number, number];
    readonly sessionengine_has_turn: (a: number, b: number, c: number) => number;
    readonly sessionengine_is_admission_held: (a: number) => number;
    readonly sessionengine_new: (a: number, b: number) => [number, number, number];
    readonly sessionengine_phase: (a: number) => [number, number];
    readonly sessionengine_revision: (a: number) => number;
    readonly sessionengine_snapshot_json: (a: number) => [number, number];
    readonly sessionengine_step_json: (a: number, b: number, c: number) => [number, number];
    readonly step_session: (a: number, b: number) => [number, number];
    readonly validate_ui_slot: (a: number, b: number) => [number, number];
    readonly wirestreamnormalizer_finish_json: (a: number, b: number, c: number) => [number, number];
    readonly wirestreamnormalizer_ingest_chunk_json: (a: number, b: number, c: number) => [number, number];
    readonly wirestreamnormalizer_new: (a: number, b: number) => [number, number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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

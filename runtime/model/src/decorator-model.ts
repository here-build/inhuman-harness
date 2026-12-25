import { registerModelClass } from "./metadata.js";
import type { AbstractModelConstructor } from "./types.js";

export function model(tag: string) {
  return function <TClass extends AbstractModelConstructor>(
    target: TClass,
    _context: ClassDecoratorContext<TClass>,
  ): TClass | void {
    registerModelClass(tag, target);
    return target;
  };
}

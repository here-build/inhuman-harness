// happy-dom@21 constructs `document` as an `HTMLDocument` whose prototype chain does not
// inherit from `window.Document`, making `document instanceof Document` false. React Aria's
// `isFocusWithin` checks `root instanceof ownerWindow.Document` and otherwise treats focus
// inside a portaled `<Popover>` as outside, pulling focus off `<ListBoxItem>` / `<MenuItem>`.
if (
  typeof document !== "undefined" &&
  typeof Document !== "undefined" &&
  typeof HTMLDocument !== "undefined" &&
  !(document instanceof Document)
) {
  const documentProto: object = Document.prototype;
  const htmlDocumentProto: object = HTMLDocument.prototype;
  Object.defineProperty(Document, Symbol.hasInstance, {
    configurable: true,
    value(instance: unknown): boolean {
      return (
        typeof instance === "object" &&
        instance !== null &&
        (Object.prototype.isPrototypeOf.call(documentProto, instance) ||
          Object.prototype.isPrototypeOf.call(htmlDocumentProto, instance))
      );
    },
  });
}

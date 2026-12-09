import {
  SaxesParser,
  type AttributeEventForOptions,
  type CDataHandler,
  type CloseTagHandler,
  type CommentHandler,
  type DoctypeHandler,
  type EndHandler,
  type ErrorHandler,
  type EventName,
  type EventNameToHandler,
  type OpenTagHandler,
  type OpenTagStartHandler,
  type PIHandler,
  type ReadyHandler,
  type SaxesAttribute,
  type SaxesAttributeNS,
  type SaxesAttributePlain,
  type SaxesOptions,
  type SaxesStartTag,
  type SaxesTag,
  type SaxesTagNS,
  type SaxesTagPlain,
  type StartTagForOptions,
  type TagForOptions,
  type TextHandler,
  type XMLDecl,
  type XMLDeclHandler,
} from "saxes";

export {
  SaxesParser,
  type AttributeEventForOptions,
  type CDataHandler,
  type CloseTagHandler,
  type CommentHandler,
  type DoctypeHandler,
  type EndHandler,
  type ErrorHandler,
  type EventName,
  type EventNameToHandler,
  type OpenTagHandler,
  type OpenTagStartHandler,
  type PIHandler,
  type ReadyHandler,
  type SaxesAttribute,
  type SaxesAttributeNS,
  type SaxesAttributePlain,
  type SaxesOptions,
  type SaxesStartTag,
  type SaxesTag,
  type SaxesTagNS,
  type SaxesTagPlain,
  type StartTagForOptions,
  type TagForOptions,
  type TextHandler,
  type XMLDecl,
  type XMLDeclHandler,
};

export type XmlSaxHandlers<O extends SaxesOptions = { readonly xmlns: false }> = {
  readonly onOpenTag?: OpenTagHandler<O>;
  readonly onCloseTag?: CloseTagHandler<O>;
  readonly onText?: TextHandler;
  readonly onCdata?: CDataHandler;
  readonly onDoctype?: DoctypeHandler;
  readonly onComment?: CommentHandler;
  readonly onError?: ErrorHandler;
  readonly onEnd?: EndHandler;
};

/** Creates a streaming XML SAX parser backed by `saxes` with optional declarative event handlers. */
export function createXmlSaxParser<O extends SaxesOptions = { readonly xmlns: false }>(
  options?: O,
  handlers?: XmlSaxHandlers<O>,
): SaxesParser<O> {
  const parser = new SaxesParser<O>(options);
  if (handlers?.onOpenTag) parser.on("opentag", handlers.onOpenTag);
  if (handlers?.onCloseTag) parser.on("closetag", handlers.onCloseTag);
  if (handlers?.onText) parser.on("text", handlers.onText);
  if (handlers?.onCdata) parser.on("cdata", handlers.onCdata);
  if (handlers?.onDoctype) parser.on("doctype", handlers.onDoctype);
  if (handlers?.onComment) parser.on("comment", handlers.onComment);
  if (handlers?.onError) parser.on("error", handlers.onError);
  if (handlers?.onEnd) parser.on("end", handlers.onEnd);
  return parser;
}

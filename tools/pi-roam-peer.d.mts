// Only the host APIs used by the plugin. Pi Roam supplies them at runtime.
declare module "@earendil-works/chord/plugins" {
  export function pluginFile(path: string): string;
}

declare module "@earendil-works/pi-roam/v1" {
  import type { defineExtension } from "@earendil-works/pi-roam/v1/worker";
  import type { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

  export type JsonObject = { [key: string]: JsonValue };
  export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
  export type MessageParam = string | number | boolean | null;
  export type MessageData<N extends string = string, K extends string = string> = {
    readonly namespace: N;
    readonly key: K;
    readonly params: MessageParam[];
  };
  export type Catalog = Readonly<Record<string, string | ((...args: never[]) => string)>>;
  type Args<V> = V extends (...args: infer A) => string ? A : [];
  type Keys<M> = {
    [K in keyof M & string]: Args<M[K]> extends readonly MessageParam[] ? K : never;
  }[keyof M & string];
  export type Translator<M> = <K extends keyof M & string>(key: K, ...args: Args<M[K]>) => string;
  type Translation = {
    readonly namespace: string;
    readonly locale: string;
    readonly messages: Catalog;
  };
  export const Translations: {
    readonly kind: "registry";
    readonly name: string;
    readonly version: number;
  };
  export type Messages<N extends string, M> = Translator<M> & {
    readonly namespace: N;
    readonly translations: readonly Translation[];
    readonly message: <K extends Keys<M>>(key: K, ...args: Args<M[K]>) => MessageData<N, K>;
  };
  export function lastName(path: string): string;
  export function plugin<const P extends string>(
    name: P,
  ): {
    messages: <M extends Catalog>(catalogs: Readonly<Record<string, M>>) => Messages<P, M>;
    id: <const S extends string>(short: S) => `${P}.${S}`;
  };

  export interface FacetHost {
    readonly _host?: never;
  }

  export interface FacetSelf {
    contribute: {
      (
        registry: typeof HarnessPlugins,
        extensions: readonly ReturnType<typeof defineExtension>[],
      ): void;
      (registry: typeof Translations, translations: readonly Translation[]): void;
    };
  }

  export interface StoreSelf {
    open: <T>(
      open: (context: unknown) => Promise<T>,
      close: (value: T, reason: unknown, context: unknown) => void | Promise<void>,
    ) => { readonly value: T };
    contribute: FacetSelf["contribute"];
  }

  export function contribute(
    host: FacetHost,
    name: string,
    register: (self: StoreSelf) => void,
  ): void;

  type Setup = (host: FacetHost, self: FacetSelf) => void;
  export function defineFacet(setup: Setup): { readonly setup: Setup };
}

declare module "@earendil-works/pi-roam/v1/worker" {
  import type { MacuseDurablePrimitives as Primitives } from "@fitchmultz/macuse/durable";

  export const defineDoc: NonNullable<Primitives["defineDoc"]>;
  export const defineExtension: Primitives["defineExtension"];
  export const defineTool: Primitives["defineTool"];
  export const section: Primitives["section"];
}

declare module "@earendil-works/pi-roam/v1/worker/harness" {
  export const HarnessPlugins: {
    readonly kind: "registry";
    readonly name: string;
    readonly version: number;
  };
}

declare module "react" {
  export interface ReactElement {
    readonly type: unknown;
    readonly props: unknown;
    readonly key: string | null;
  }
  export type ReactNode =
    | ReactElement
    | string
    | number
    | boolean
    | null
    | undefined
    | readonly ReactNode[];
  export type ComponentType<P> = (props: P) => ReactElement | null;
}

declare module "react/jsx-runtime" {
  import type { ReactElement } from "react";
  export namespace JSX {
    type Element = ReactElement;
    interface ElementChildrenAttribute {
      children: unknown;
    }
    interface IntrinsicAttributes {
      key?: string | number;
    }
  }
}

declare module "*.module.css" {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}

declare module "@earendil-works/elanor-react" {
  import type { ComponentType, ReactNode } from "react";
  type Props = { readonly children?: ReactNode; readonly className?: string | undefined };
  export const FileCard: {
    readonly Root: ComponentType<Props>;
    readonly Title: ComponentType<Props>;
    readonly Description: ComponentType<Props>;
    readonly Icon: ComponentType<Props>;
  };
  export const Stack: ComponentType<
    Props & {
      readonly direction?: "row" | "column";
      readonly align?: "start" | "center" | "end" | "stretch";
      readonly gap?: "xxSmall" | "xSmall" | "small" | "medium" | "large" | "xLarge" | "auto";
      readonly role?: "list" | "listitem";
    }
  >;
  export const Text: ComponentType<Props>;
}

declare module "@earendil-works/pi-roam/v1/web" {
  import type { Messages, Translator } from "@earendil-works/pi-roam/v1";
  import type { ReactElement } from "react";
  export function useMessages<N extends string, M>(
    messages: Messages<N, M>,
  ): { readonly t: Translator<M>; readonly locale: string | undefined };
  export function CheckIcon(): ReactElement;
  export function ComputerIcon(): ReactElement;
  export function ErrorIcon(): ReactElement;
  export function ImageIcon(): ReactElement;
  export function WarningIcon(): ReactElement;
}

declare module "@earendil-works/pi-roam/v1/web/transcript" {
  import type { FacetSelf, JsonObject, JsonValue, MessageData } from "@earendil-works/pi-roam/v1";
  import type { ComponentType } from "react";
  export type CardArgs =
    | { readonly kind: "object"; readonly value: JsonObject }
    | { readonly kind: "cut"; readonly text: string };
  export type CardCall = {
    readonly name: string;
    readonly args: CardArgs;
    readonly status:
      | "pending"
      | "running"
      | "parked"
      | "done"
      | "error"
      | "interrupted"
      | "cancelled";
    readonly session: string;
    readonly subject?: JsonObject | null;
  };
  export type ItemCall = CardCall & {
    readonly output?: string;
    readonly details?: JsonValue;
    readonly error?: string;
  };
  export type NestedCall = ItemCall & {
    readonly toolCall: string;
    readonly depth: number;
    readonly durationMs?: number;
  };
  export type ToolCall = CardCall & {
    readonly toolCall: string;
    readonly parked?: true;
    readonly output: string;
    readonly details?: JsonValue;
    readonly diagnostics: readonly {
      readonly severity: "info" | "warn" | "error";
      readonly message: string;
      readonly code?: string;
    }[];
  };
  export type Label = {
    readonly kind: "command" | "search" | "read" | "edit" | "script" | "agent" | "file" | "tool";
    readonly verb: MessageData;
    readonly object?: string;
    readonly extra?: MessageData;
  };
  export type ToolCard = {
    describe?: (call: CardCall) => Label;
    running?: (call: CardCall) => Label;
    description?: (call: ToolCall) => MessageData | string | undefined;
    failure?: (call: ToolCall) => MessageData | undefined;
    file?: (call: ToolCall) => string | undefined;
    summary?: (count: number, place: "first" | "later") => { message: MessageData; count: number };
    input?: (call: ToolCall) => { readonly code: string; readonly language?: string } | null;
    detail?: ComponentType<{ call: ToolCall }>;
    callDetail?: ComponentType<{ call: NestedCall }>;
    standalone?: true | ((args: CardArgs) => boolean);
    item?: ComponentType<{ call: ItemCall }>;
  };
  export const PathChip: ComponentType<{ readonly path: string; readonly label?: string }>;
  export function toolCard(self: FacetSelf, tool: string, card: ToolCard): void;
}

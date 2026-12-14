export interface Node {
  type?: string;
  props?: Record<string, unknown>;
  hover?: Record<string, unknown>;
  children?: unknown[];
}

const asNode = (value: unknown): Node | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Node) : undefined;

const kids = (node: Node): unknown[] =>
  node.children ?? (Array.isArray(node.props?.children) ? (node.props?.children as unknown[]) : []);

/** Every node of the tree, outermost first, in document order. */
export function nodes(tree: unknown): Node[] {
  const out: Node[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    const node = asNode(value);
    if (node === undefined) return;
    out.push(node);
    kids(node).forEach(walk);
  };
  walk(tree);
  return out;
}

/** The text a node shows: its strings, a Button's label, its children's, in order. */
export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("");
  const node = asNode(value);
  if (node === undefined) return "";
  if (node.type === "Button") return String(node.props?.label ?? "");
  return kids(node).map(textOf).join(node.props?.flexDirection === "row" ? " " : "");
}

/** The node keyed `key`, or undefined. */
export const keyed = (tree: unknown, key: string): Node | undefined =>
  nodes(tree).find((node) => node.props?.key === key);

const cells = (text: string) => [...text].length;

/** The cells a one-line drawing takes. */
export function rowCells(value: unknown): number {
  if (typeof value === "string") return cells(value);
  if (Array.isArray(value)) return value.reduce((sum: number, child) => sum + rowCells(child), 0);
  const node = asNode(value);
  if (node === undefined) return 0;
  if (node.type === "Button") return cells(String(node.props?.label ?? ""));
  if (node.type === "Text") return kids(node).reduce((sum: number, child) => sum + rowCells(child), 0);
  const children = kids(node);
  if (node.props?.flexDirection === "row") {
    const gap = typeof node.props?.columnGap === "number" ? (node.props.columnGap as number) : 0;
    return (
      children.reduce((sum: number, child) => sum + rowCells(child), 0) +
      gap * Math.max(0, children.length - 1)
    );
  }
  return Math.max(0, ...children.map(rowCells));
}

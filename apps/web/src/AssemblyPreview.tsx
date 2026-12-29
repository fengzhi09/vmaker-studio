import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelSpec } from '@vmaker/shared';
import { Preview } from './ModelGlb';

type MeshNode = { node: number; name: string; mesh: boolean; parent?: number };
type PreviewMode = 'whole' | 'open' | 'bottom';

const INTERNAL_RE = /内部|模块/;
const SHELL_RE = /Group__shell|upper[_\s-]?shell|chassis[_\s-]?base|top[_\s-]?protrusion|(^|[:/_\s-])shell($|[:/_\s-])|外壳|壳体|上盖|顶盖|遮挡|upper[_\s-]?lid|top[_\s-]?(?:cover|lid)/i;
const KEEP_RE = /内部|模块|支承|支撑|支架|support|电机|马达|电机|传动|齿轮|轮|刷|胎|履带|驱动|风机|转轴|激光|雷达/;

/** 从结构设计稿求解结果中识别内部结构分组或内部件，不绑定具体产品。 */
export function hasInternalStructure(result: {
  spec?: { parts?: readonly { name?: string; group?: string }[] };
  report?: { groups?: readonly { name?: string }[] };
}): boolean {
  const parts = result.spec?.parts ?? [];
  if (parts.some(part => /内部/.test(part.group ?? '') || INTERNAL_RE.test(part.name ?? ''))) return true;
  return (result.report?.groups ?? []).some(group => /内部结构/.test(group.name ?? ''));
}

function nodeNodes(src: string): MeshNode[] | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.modelNodes?.(src);
  } catch {
    return undefined;
  }
}

function nodeSignature(nodes: MeshNode[] | undefined): string {
  if (!nodes) return '';
  return nodes.map(node => [node.node, node.name, node.parent ?? '', node.mesh ? 1 : 0].join(':')).join('|');
}

/** 仅隐藏壳体外盖、顶盖与遮挡体；保护内部结构、支承和底盘下运动机构。 */
export function shellHiddenNodes(nodes: readonly MeshNode[]): number[] {
  const children = new Map<number, MeshNode[]>();
  for (const item of nodes) {
    if (item.parent === undefined) continue;
    const list = children.get(item.parent) ?? [];
    list.push(item);
    children.set(item.parent, list);
  }
  const protectedSubtree = (root: MeshNode, seen: Set<number>): boolean => {
    if (seen.has(root.node)) return false;
    seen.add(root.node);
    if (INTERNAL_RE.test(root.name) || KEEP_RE.test(root.name)) return true;
    return (children.get(root.node) ?? []).some(child => protectedSubtree(child, seen));
  };
  const hidden = new Set<number>();
  for (const item of nodes) {
    if (!SHELL_RE.test(item.name) || KEEP_RE.test(item.name) || INTERNAL_RE.test(item.name)) continue;
    if (protectedSubtree(item, new Set())) continue;
    hidden.add(item.node);
    const stack = [...(children.get(item.node) ?? [])];
    while (stack.length) {
      const child = stack.pop()!;
      if (KEEP_RE.test(child.name) || INTERNAL_RE.test(child.name)) continue;
      hidden.add(child.node);
      stack.push(...(children.get(child.node) ?? []));
    }
  }
  return [...hidden].sort((a, b) => a - b);
}

function hasInternalNode(nodes: readonly MeshNode[] | undefined): boolean {
  return !!nodes?.some(node => INTERNAL_RE.test(node.name));
}

export function AssemblyPreview({ src, spec }: { src: string; spec: ModelSpec }) {
  const [mode, setMode] = useState<PreviewMode>('whole');
  const [nodes, setNodes] = useState<MeshNode[] | undefined>(() => nodeNodes(src));
  const signatureRef = useRef(nodeSignature(nodes));

  const refreshNodes = useCallback(() => {
    const next = nodeNodes(src);
    const signature = nodeSignature(next);
    if (signature === signatureRef.current) return;
    signatureRef.current = signature;
    setNodes(next);
  }, [src]);

  useEffect(() => {
    signatureRef.current = '';
    refreshNodes();
    setMode('whole');
  }, [src, refreshNodes]);

  const ready = useCallback(() => { refreshNodes(); }, [refreshNodes]);

  const hiddenKey = useMemo(() => shellHiddenNodes(nodes ?? []).join(','), [nodes]);
  const openAvailable = hiddenKey.length > 0 && hasInternalNode(nodes);

  const wholeSpec = useMemo<ModelSpec>(() => ({ base: { src }, parts: [] }), [src]);
  const openSpec = useMemo<ModelSpec>(() => {
    if (!openAvailable || !nodes) return wholeSpec;
    const hidden = hiddenKey.split(',').filter(Boolean).map(Number);
    if (hidden.length === 0) return wholeSpec;
    return { base: { src, nodes: hidden.map(node => ({ node, hidden: true })) }, parts: [] };
  }, [hiddenKey, nodes, openAvailable, src, wholeSpec]);

  const active = mode === 'open' && openAvailable ? 'open' : mode === 'bottom' ? 'bottom' : 'whole';
  const viewSpec = active === 'open' ? openSpec : wholeSpec;
  const pitch = active === 'open' ? 85 : active === 'bottom' ? -85 : 20;
  const angle = active === 'whole' ? 25 : 0;
  const name = active === 'open' ? '开盖内部预览' : active === 'bottom' ? '底面预览' : '装配候选模型';

  const options: Array<{ id: PreviewMode; label: string; disabled?: boolean }> = [
    { id: 'whole', label: '整机' },
    { id: 'open', label: '开盖', disabled: !openAvailable },
    { id: 'bottom', label: '底面' },
  ];

  return <div className="assemblyFitPreviewView">
    <div className="assemblyFitSegmented" role="group" aria-label="预览视角">
      {options.map(option => <button key={option.id} type="button"
        className="assemblyFitSegment" aria-pressed={active === option.id}
        disabled={option.disabled}
        title={option.disabled && option.id === 'open' ? '模型缺少内部节点' : undefined}
        onClick={() => setMode(option.id)}>{option.label}</button>)}
    </div>
    <Preview spec={viewSpec} name={name} pitch={pitch} angle={angle} ready={ready} />
  </div>;
}

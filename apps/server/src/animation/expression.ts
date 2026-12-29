export type Variables = Map<string, number>;
export type Formula = (vars: Variables) => number;

const clamp = (t: number) => Math.min(1, Math.max(0, t));
function ease(t: number) {
  const x = clamp(t);
  return x * x * (3 - 2 * x);
}

const functions = new Map<string, (...x: number[]) => number>([
  ['sin', Math.sin], ['cos', Math.cos], ['abs', Math.abs], ['sqrt', Math.sqrt],
  ['min', Math.min], ['max', Math.max], ['ease', ease], ['pow', Math.pow],
  ['mix', (a, b, t) => a + (b - a) * t],
  ['smooth', (a, b, t) => ease((t - a) / (b - a))],
  ['street', x => 0.54 + Math.max(0, -x - 4) * 0.118],
  ['clamp', (x, a, b) => Math.max(a, Math.min(b, x))],
]);
functions.set('lerp', functions.get('mix')!);
functions.set('smoothstep', functions.get('smooth')!);

// 只构造算术闭包。变量的值每帧按行计算一次，避免引用链重复展开。
export function formula(source: string, names: Set<string>, colorSlot = false): Formula {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/.exec(source)?.[1];
  if (hex) {
    const color = Number.parseInt(hex.length === 3 ? hex.replace(/./g, '$&$&') : hex, 16);
    return () => color;
  }
  if (/^0x[\da-f]{1,6}$/.test(source) ||
      (colorSlot && /^[\da-f]{6}$/.test(source) && Number.isNaN(Number(source)) && !names.has(source))) {
    const color = Number.parseInt(source, 16);
    return () => color;
  }
  const tokens = source.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z_][a-z_0-9]*|\S/g) ?? [];
  if (tokens.length > 100) throw new Error('单个表达式超过 100 个词符');
  let index = 0;

  function group(): Formula {
    const token = tokens[index++];
    if (token === '-') {
      const value = group();
      return vars => -value(vars);
    }
    if (token === '+') return group();
    if (token === '(') {
      const value = expression();
      if (tokens[index++] !== ')') throw new Error('表达式缺少右括号');
      return value;
    }
    if (/^[.0-9]/.test(token)) {
      const value = Number(token);
      if (!Number.isFinite(value)) throw new Error('数值无效');
      return () => value;
    }
    if (tokens[index] !== '(') {
      if (!names.has(token)) throw new Error('表达式有未定义变量或缺少操作数');
      return vars => vars.get(token)!;
    }
    const fn = functions.get(token);
    if (!fn) throw new Error('表达式有未知函数');
    index++;
    const args = [expression()];
    while (tokens[index] === ',') {
      index++;
      args.push(expression());
    }
    if (tokens[index++] !== ')') throw new Error(`${token} 缺少右括号`);
    if (token === 'clamp' && args.length === 1) return vars => clamp(args[0](vars));
    if (args.length !== fn.length) throw new Error(`${token} 需要 ${fn.length} 个参数`);
    return vars => fn(...args.map(arg => arg(vars)));
  }

  function expression(priority = 0): Formula {
    let result = group();
    while (index < tokens.length) {
      const op = tokens[index];
      const level = op === '+' || op === '-' ? 1 : op === '*' || op === '/' ? 2 : 0;
      if (level <= priority) break;
      index++;
      const left = result;
      const right = expression(level);
      switch (op) {
        case '+': result = vars => left(vars) + right(vars); break;
        case '-': result = vars => left(vars) - right(vars); break;
        case '*': result = vars => left(vars) * right(vars); break;
        case '/': result = vars => left(vars) / right(vars); break;
      }
    }
    return result;
  }
  const value = expression();
  if (index !== tokens.length) throw new Error('表达式中含无效符号');
  return value;
}

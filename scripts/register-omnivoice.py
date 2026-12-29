#!/usr/bin/env python3
"""OmniVoice 服务启动后钩子：等待本机 8003 服务就绪并注册 64 个预置参考音色。

只访问 http://127.0.0.1:8003，不依赖第三方库。目录下每个 <name>.wav 需要同名
<name>.txt 作为参考文本。注册接口为 POST /v1/audio/voices。
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import time
from pathlib import Path
from typing import Callable, Iterable
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

BASE_URL = "http://127.0.0.1:8003"
DEFAULT_VOICES_DIR = Path.home() / ".local" / "share" / "vmaker-v5" / "omnivoice" / "voices"
DEFAULT_EXPECTED_COUNT = 64
DEFAULT_WAIT_SECONDS = 120.0
DEFAULT_REQUEST_TIMEOUT = 60.0
HEALTH_TIMEOUT = 5.0
DEFAULT_ATTEMPTS = 3
POLL_INTERVAL = 1.0


class RegisterError(RuntimeError):
    """可读的注册失败原因。"""


class TransientError(RuntimeError):
    """网络或服务端临时故障，可重试。"""


def build_local_opener():
    """忽略系统代理，确保只连接本机 OmniVoice 服务。"""
    return build_opener(ProxyHandler({}))


def _status_of(resp) -> int:
    status = getattr(resp, "status", None)
    if status is None:
        status = resp.getcode()
    return int(status)


def _read_error_body(err: HTTPError) -> str:
    try:
        body = err.read(2048).decode("utf-8", "replace").strip()
    except Exception:
        body = ""
    if not body:
        return ""
    try:
        parsed = json.loads(body)
        if isinstance(parsed, dict):
            error = parsed.get("error")
            if isinstance(error, str):
                return error
            if isinstance(error, dict) and isinstance(error.get("message"), str):
                return error["message"]
    except ValueError:
        pass
    return body[:200]


def check_health(opener, timeout: float = HEALTH_TIMEOUT) -> bool:
    req = Request(f"{BASE_URL}/health", method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = _status_of(resp)
            body = resp.read(4096)
    except HTTPError as exc:
        raise TransientError(f"HTTP {exc.code}") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise TransientError(str(getattr(exc, "reason", exc))) from exc
    if status != 200:
        raise TransientError(f"HTTP {status}")
    try:
        payload = json.loads(body.decode("utf-8"))
        if not isinstance(payload, dict) or payload.get("status") != "ok":
            raise TransientError("健康检查未返回 status=ok")
    except (UnicodeDecodeError, ValueError) as exc:
        raise TransientError("健康检查响应不是有效 JSON") from exc
    return True


def wait_for_health(
    opener,
    wait_seconds: float = DEFAULT_WAIT_SECONDS,
    *,
    poll_interval: float = POLL_INTERVAL,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    log: Callable[[str], None] = print,
) -> None:
    if wait_seconds < 0:
        raise RegisterError("等待时间不能为负数")
    deadline = clock() + wait_seconds
    last_error = "未收到响应"
    attempt = 0
    while True:
        attempt += 1
        try:
            check_health(opener, timeout=max(0.5, min(HEALTH_TIMEOUT, max(1.0, wait_seconds))))
            log(f"OmniVoice 服务已就绪：{BASE_URL}（第 {attempt} 次检查）")
            return
        except TransientError as exc:
            last_error = str(exc)
        except Exception as exc:  # 防御异常 opener，仍按未就绪重试
            last_error = str(exc)
        now = clock()
        if now >= deadline:
            break
        sleep(min(poll_interval, max(0.0, deadline - now)))
    raise RegisterError(
        f"OmniVoice 服务未就绪（{BASE_URL}，等待 {wait_seconds:g} 秒）：{last_error}"
    )


def load_pairs(voices_dir: Path, expected_count: int = DEFAULT_EXPECTED_COUNT) -> list[tuple[str, Path, Path]]:
    if not voices_dir.is_dir():
        raise RegisterError(f"音色目录不存在：{voices_dir}")
    wavs = sorted(voices_dir.glob("*.wav"))
    txts = sorted(voices_dir.glob("*.txt"))
    if not wavs:
        raise RegisterError(f"音色目录中没有 wav 文件：{voices_dir}")
    wav_stems = {path.stem for path in wavs}
    txt_stems = {path.stem for path in txts}
    missing_txt = sorted(wav_stems - txt_stems)
    missing_wav = sorted(txt_stems - wav_stems)
    if missing_txt:
        raise RegisterError("缺少参考文本 txt：" + ", ".join(missing_txt[:8]))
    if missing_wav:
        raise RegisterError("缺少对应 wav：" + ", ".join(missing_wav[:8]))
    if expected_count > 0 and len(wavs) != expected_count:
        raise RegisterError(f"应有 {expected_count} 对 wav/txt，实际找到 {len(wavs)} 对：{voices_dir}")
    pairs: list[tuple[str, Path, Path]] = []
    for wav in wavs:
        txt = wav.with_suffix(".txt")
        try:
            ref_text = txt.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise RegisterError(f"读取 {txt.name} 失败：{exc}") from exc
        if not ref_text:
            raise RegisterError(f"{txt.name} 内容为空")
        try:
            size = wav.stat().st_size
        except OSError as exc:
            raise RegisterError(f"读取 {wav.name} 失败：{exc}") from exc
        if size < 12:
            raise RegisterError(f"{wav.name} 不是有效 wav 文件")
        pairs.append((wav.stem, wav, txt))
    return pairs


def register_one(
    opener,
    name: str,
    wav_bytes: bytes,
    ref_text: str,
    *,
    timeout: float = DEFAULT_REQUEST_TIMEOUT,
) -> None:
    payload = json.dumps({
        "name": name,
        "ref_text": ref_text,
        "wav_b64": base64.b64encode(wav_bytes).decode("ascii"),
    }).encode("utf-8")
    req = Request(
        f"{BASE_URL}/v1/audio/voices",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = _status_of(resp)
            body = resp.read(4096)
    except HTTPError as exc:
        detail = _read_error_body(exc)
        if exc.code >= 500 or exc.code == 429:
            raise TransientError(f"HTTP {exc.code}{('：' + detail) if detail else ''}") from exc
        raise RegisterError(f"注册 {name} 失败（HTTP {exc.code}）{('：' + detail) if detail else ''}") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise TransientError(str(getattr(exc, "reason", exc))) from exc
    if status < 200 or status >= 300:
        raise RegisterError(f"注册 {name} 失败（HTTP {status}）：{body[:200]!r}")


def register_all(
    opener,
    pairs: Iterable[tuple[str, Path, Path]],
    *,
    attempts: int = DEFAULT_ATTEMPTS,
    timeout: float = DEFAULT_REQUEST_TIMEOUT,
    sleep: Callable[[float], None] = time.sleep,
    log: Callable[[str], None] = print,
) -> int:
    if attempts < 1:
        raise RegisterError("重试次数至少为 1")
    count = 0
    pair_list = list(pairs)
    total = len(pair_list)
    for index, (name, wav_path, txt_path) in enumerate(pair_list, start=1):
        try:
            wav_bytes = wav_path.read_bytes()
            ref_text = txt_path.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise RegisterError(f"读取音色 {name} 文件失败：{exc}") from exc
        if not ref_text:
            raise RegisterError(f"{txt_path.name} 内容为空")
        last_error = ""
        for attempt in range(1, attempts + 1):
            try:
                register_one(opener, name, wav_bytes, ref_text, timeout=timeout)
                last_error = ""
                break
            except RegisterError:
                raise
            except TransientError as exc:
                last_error = str(exc)
                if attempt < attempts:
                    delay = min(2 ** (attempt - 1), 5)
                    log(f"注册 {name} 暂时失败（第 {attempt}/{attempts} 次）：{last_error}，{delay} 秒后重试")
                    sleep(delay)
        if last_error:
            raise RegisterError(f"注册 {name} 失败（已重试 {attempts} 次）：{last_error}")
        count += 1
        log(f"已注册音色 {index}/{total}：{name}")
    return count


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="等待本机 OmniVoice 服务就绪并注册预置参考音色")
    parser.add_argument("--voices-dir", default=str(DEFAULT_VOICES_DIR), help="同名 wav/txt 音色目录")
    parser.add_argument(
        "--expected-count", type=int, default=DEFAULT_EXPECTED_COUNT,
        help="要求找到的音色对数量，0 表示不检查数量（默认 64）",
    )
    parser.add_argument("--wait-seconds", type=float, default=DEFAULT_WAIT_SECONDS, help="等待服务健康的最长秒数")
    parser.add_argument("--attempts", type=int, default=DEFAULT_ATTEMPTS, help="每个音色的最大注册尝试次数")
    parser.add_argument("--request-timeout", type=float, default=DEFAULT_REQUEST_TIMEOUT, help="单次请求超时秒数")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        voices_dir = Path(args.voices_dir).expanduser()
        pairs = load_pairs(voices_dir, args.expected_count)
        opener = build_local_opener()
        wait_for_health(opener, args.wait_seconds)
        count = register_all(
            opener, pairs, attempts=args.attempts, timeout=args.request_timeout,
        )
    except RegisterError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("已中断注册", file=sys.stderr)
        return 130
    print(f"OmniVoice 音色注册完成：{count} 个，服务 {BASE_URL}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

//! pty.*：终端会话。
//!
//! 与 Swift 版（native/PTY.swift）的事件契约保持一致：
//!   - 输出通过事件推送 {"event":"pty.data","id":"…","data":"<base64>"}
//!   - 退出推送 {"event":"pty.exit","id":"…","code":<int>}
//! 请求保持同步应答，输出走异步事件，避免每次按键都等一次 RPC。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, OnceLock};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};

pub type Out = Arc<Mutex<Box<dyn Write + Send>>>;

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn seq() -> &'static Mutex<u64> {
    static N: OnceLock<Mutex<u64>> = OnceLock::new();
    N.get_or_init(|| Mutex::new(0))
}

fn emit(out: &Out, payload: Value) {
    let mut guard = match out.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let _ = writeln!(guard, "{}", payload);
    let _ = guard.flush();
}

fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn open(params: &Value, out: &Out) -> Result<Value, (&'static str, String)> {
    let program = params
        .get("program")
        .and_then(|v| v.as_str())
        .unwrap_or("/bin/zsh")
        .to_string();
    let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| ("EPTY", format!("openpty 失败: {e}")))?;

    let mut cmd = CommandBuilder::new(&program);
    if let Some(args) = params.get("args").and_then(|v| v.as_array()) {
        for a in args.iter().filter_map(|v| v.as_str()) {
            cmd.arg(a);
        }
    }
    if let Some(env) = params.get("env").and_then(|v| v.as_object()) {
        for (k, v) in env {
            if let Some(s) = v.as_str() {
                cmd.env(k, s);
            }
        }
    }
    if let Some(cwd) = params.get("cwd").and_then(|v| v.as_str()) {
        cmd.cwd(cwd);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| ("ESPAWN", format!("启动失败: {e}")))?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| ("EPTY", format!("读取端复制失败: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| ("EPTY", format!("写入端获取失败: {e}")))?;

    let id = {
        let mut n = seq().lock().map_err(|_| ("ELOCK", "seq 锁 poisoned".to_string()))?;
        *n += 1;
        format!("core-pty-{}", *n)
    };

    let out_for_reader = Arc::clone(out);
    let id_for_reader = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    emit(
                        &out_for_reader,
                        json!({ "event": "pty.data", "id": id_for_reader, "data": b64(&buf[..n]) }),
                    );
                }
                Err(_) => break,
            }
        }
        // 读数线程结束时把 id 对应的会话摘掉，并通知前端
        if let Ok(mut map) = sessions().lock() {
            map.remove(&id_for_reader);
        }
        emit(
            &out_for_reader,
            json!({ "event": "pty.exit", "id": id_for_reader, "code": 0 }),
        );
    });

    sessions()
        .lock()
        .map_err(|_| ("ELOCK", "sessions 锁 poisoned".to_string()))?
        .insert(id.clone(), Session { master: pair.master, writer, child });

    Ok(json!({ "id": id }))
}

pub fn write(params: &Value) -> Result<Value, (&'static str, String)> {
    let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let data = params.get("data").and_then(|v| v.as_str()).unwrap_or("");
    let bytes = B64
        .decode(data)
        .map_err(|e| ("EINVAL", format!("base64 解码失败: {e}")))?;
    let mut map = sessions().lock().map_err(|_| ("ELOCK", "sessions 锁 poisoned".to_string()))?;
    let s = map.get_mut(id).ok_or(("ENOENT", format!("会话不存在: {id}")))?;
    s.writer
        .write_all(&bytes)
        .map_err(|e| ("EIO", format!("写入失败: {e}")))?;
    let _ = s.writer.flush();
    Ok(json!({ "ok": true }))
}

pub fn resize(params: &Value) -> Result<Value, (&'static str, String)> {
    let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
    let mut map = sessions().lock().map_err(|_| ("ELOCK", "sessions 锁 poisoned".to_string()))?;
    let s = map.get_mut(id).ok_or(("ENOENT", format!("会话不存在: {id}")))?;
    s.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| ("EIO", format!("resize 失败: {e}")))?;
    Ok(json!({ "ok": true }))
}

pub fn close(params: &Value) -> Result<Value, (&'static str, String)> {
    let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut map = sessions().lock().map_err(|_| ("ELOCK", "sessions 锁 poisoned".to_string()))?;
    if let Some(mut s) = map.remove(id) {
        let _ = s.child.kill();
    }
    Ok(json!({ "ok": true }))
}

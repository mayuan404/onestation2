//! onestation2 v2 core.
//!
//! 协议：stdin/stdout 上的一行一个 JSON 对象（NDJSON）。
//!   请求 {"id":1,"method":"fs.list","params":{"path":"/tmp"}}
//!   结果 {"id":1,"result":{...}}
//!   错误 {"id":1,"error":{"code":"ENOENT","message":"..."}}
//!   事件 {"event":"pty.data","id":"core-pty-1","data":"<base64>"}
//!
//! 约定：与前端 `invoke('fs.list', …)` 的方法名、参数、返回结构保持一致，
//! 这样宿主只需要把消息转进来，前端一行都不用改。

mod fs_api;
mod pty_api;
mod rpc;

use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

use pty_api::Out;

fn main() {
    let out: Out = Arc::new(Mutex::new(Box::new(io::stdout())));
    {
        let mut guard = out.lock().unwrap();
        let _ = writeln!(
            guard,
            r#"{{"ready":true,"proto":1,"version":"{}"}}"#,
            env!("CARGO_PKG_VERSION")
        );
        let _ = guard.flush();
    }

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let reply = rpc::handle_line(line, &out);
        let mut guard = match out.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if writeln!(guard, "{}", reply).is_err() || guard.flush().is_err() {
            break;
        }
    }
}

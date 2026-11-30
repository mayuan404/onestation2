//! OneStation v2 core.
//!
//! 协议：stdin/stdout 上的一行一个 JSON 对象（NDJSON）。
//!   请求 {"id":1,"method":"fs.list","params":{"path":"/tmp"}}
//!   结果 {"id":1,"result":{...}}
//!   错误 {"id":1,"error":{"code":"ENOENT","message":"..."}}
//!
//! 约定：与前端 `invoke('fs.list', …)` 的方法名、参数、返回结构保持一致，
//! 这样宿主只需要把消息转进来，前端一行都不用改。

mod fs_api;
mod rpc;

use std::io::{self, BufRead, Write};

fn main() {
    let stdin = io::stdin();
    let mut out = io::stdout();
    let mut lines = stdin.lock().lines();

    // 启动时给宿主一个握手包，方便确认二进制能跑
    let _ = writeln!(out, r#"{{"ready":true,"proto":1,"version":"{}"}}"#, env!("CARGO_PKG_VERSION"));
    let _ = out.flush();

    while let Some(Ok(line)) = lines.next() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let reply = rpc::handle_line(line);
        if writeln!(out, "{}", reply).is_err() {
            break;
        }
        if out.flush().is_err() {
            break;
        }
    }
}

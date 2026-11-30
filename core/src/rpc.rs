use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

pub fn handle_line(line: &str) -> String {
    let req: Request = match serde_json::from_str(line) {
        Ok(r) => r,
        Err(e) => return error(Value::Null, "EINVAL", &format!("无法解析请求: {e}")),
    };
    let id = req.id.clone();
    match dispatch(&req.method, &req.params) {
        Ok(v) => json!({ "id": id, "result": v }).to_string(),
        Err((code, msg)) => error(id, code, &msg),
    }
}

fn dispatch(method: &str, params: &Value) -> Result<Value, (&'static str, String)> {
    match method {
        "core.ping" => Ok(json!({ "pong": true, "proto": 1 })),
        "fs.list" => crate::fs_api::list(params),
        "fs.stat" => crate::fs_api::stat(params),
        "fs.read" => crate::fs_api::read(params),
        "fs.write" => crate::fs_api::write(params),
        other => Err(("ENOMETHOD", format!("未实现的方法: {other}"))),
    }
}

fn error(id: Value, code: &str, message: &str) -> String {
    json!({ "id": id, "error": { "code": code, "message": message } }).to_string()
}

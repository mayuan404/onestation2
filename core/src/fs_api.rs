//! fs.* 的最小实现：先覆盖"读目录 / 读文件 / 写文件 / 取属性"四条主路径。
//!
//! 返回结构与 Swift 版保持一致（见 native/main.swift 的 FS.list / FS.read），
//! 方便宿主直接把结果透传给前端。
//!
//! 尚未覆盖（刻意留在 Swift 侧，等 vault 语义想清楚再迁）：
//!   - 加密目录（.bnbook-vault）的读写
//!   - .app 过滤与隐藏规则的全部细节
//!   - 24MB 大文件保护之外的二进制判定

use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

type RpcError = (&'static str, String);

fn param_path(params: &Value) -> Result<String, RpcError> {
    params
        .get("path")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or(("EINVAL", "缺少 path 参数".to_string()))
}

fn mtime_of(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn list(params: &Value) -> Result<Value, RpcError> {
    let path = param_path(params)?;
    let dir = Path::new(&path);
    let read = fs::read_dir(dir).map_err(|e| ("ENOENT", format!("无法读取目录 {path}: {e}")))?;

    let mut out: Vec<Value> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".DS_Store" || name == ".bnbook-vault" {
            continue;
        }
        let full = entry.path();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        if is_dir && name.ends_with(".app") {
            continue;
        }
        // 加密文件在列表里要按去掉后缀的名字显示，并标记 encrypted（与 Swift 版一致）
        let encrypted = !is_dir && name.ends_with(".bnenc");
        let display = if encrypted {
            name.trim_end_matches(".bnenc").to_string()
        } else {
            name.clone()
        };
        let ext = if is_dir {
            String::new()
        } else {
            Path::new(&name)
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default()
        };
        // 加密目录在父目录列表里要带上标记，否则侧边栏不会显示锁、也点不出解锁流程
        let vault = is_dir && full.join(".bnbook-vault").exists();
        out.push(json!({
            "name": name,
            "displayName": display,
            "path": full.to_string_lossy(),
            "isDir": is_dir,
            "size": meta.len(),
            "mtime": mtime_of(&meta),
            "encrypted": encrypted,
            "ext": ext,
            "hidden": display.starts_with('.'),
            "vault": vault,
            "inVault": false,   // 与 Swift 一致：列出父目录时，加密目录本身不算「在加密目录内」
            "vaultRoot": String::new()
        }));
    }

    out.sort_by(|a, b| {
        let ad = a["isDir"].as_bool().unwrap_or(false);
        let bd = b["isDir"].as_bool().unwrap_or(false);
        if ad != bd {
            return bd.cmp(&ad);
        }
        let an = a["displayName"].as_str().unwrap_or("").to_lowercase();
        let bn = b["displayName"].as_str().unwrap_or("").to_lowercase();
        an.cmp(&bn)
    });

    Ok(Value::Array(out))
}

pub fn stat(params: &Value) -> Result<Value, RpcError> {
    let path = param_path(params)?;
    let meta = fs::metadata(&path).map_err(|e| ("ENOENT", format!("{path}: {e}")))?;
    Ok(json!({
        "mtime": mtime_of(&meta),
        "size": meta.len(),
        "isDir": meta.is_dir()
    }))
}

pub fn read(params: &Value) -> Result<Value, RpcError> {
    let path = param_path(params)?;
    const MAX_BYTES: u64 = 24 * 1024 * 1024;
    let meta = fs::metadata(&path).map_err(|e| ("ENOENT", format!("{path}: {e}")))?;
    if meta.len() > MAX_BYTES {
        return Err(("EFBIG", format!("文件超过 24MB，拒绝读入: {path}")));
    }
    let bytes = fs::read(&path).map_err(|e| ("EIO", format!("{path}: {e}")))?;
    let text = match String::from_utf8(bytes) {
        Ok(t) => t,
        Err(_) => return Err(("EBINARY", format!("不是 UTF-8 文本: {path}"))),
    };
    Ok(json!({ "text": text, "mtime": mtime_of(&meta) }))
}

pub fn write(params: &Value) -> Result<Value, RpcError> {
    let path = param_path(params)?;
    let text = params
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or(("EINVAL", "缺少 text 参数".to_string()))?;
    if let Some(dir) = Path::new(&path).parent() {
        fs::create_dir_all(dir).map_err(|e| ("EIO", format!("无法创建目录: {e}")))?;
    }
    fs::write(&path, text).map_err(|e| ("EIO", format!("{path}: {e}")))?;
    let meta = fs::metadata(&path).map_err(|e| ("EIO", format!("{path}: {e}")))?;
    Ok(json!({ "mtime": mtime_of(&meta) }))
}

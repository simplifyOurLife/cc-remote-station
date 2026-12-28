//! 在线升级：从 GitHub Releases 的 latest.json 检查新版本，下载签名过的安装包并安装
//! 逻辑放在 Rust 侧而不用插件的 JS 接口，是为了能按用户设置走代理（国内直连 GitHub 常不通）

use serde::Serialize;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::CmdResult;

/// 检查到的新版本，安装时直接用，不再重新请求。带发起序号：几次检查同时进行时，晚返回的旧检查不覆盖新检查的结果
#[derive(Default)]
pub struct Pending {
    seq: AtomicU64,
    found: Mutex<(u64, Option<Update>)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current: String,
    notes: String,
    date: Option<String>,
}

/// 检查结果。no_package：有新版本，但发布源里还没有本机系统的安装包（各平台分开构建，可能晚到）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checked {
    info: Option<UpdateInfo>,
    no_package: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

/// 空字符串表示不手动指定，跟随系统代理
fn updater(app: &AppHandle, proxy: &str) -> anyhow::Result<tauri_plugin_updater::Updater> {
    let mut b = app.updater_builder().timeout(Duration::from_secs(30));
    let proxy = proxy.trim();
    if !proxy.is_empty() {
        let url: Url = proxy.parse().map_err(|_| anyhow::anyhow!("代理地址格式不对，应类似 http://127.0.0.1:7890"))?;
        b = b.proxy(url);
    }
    Ok(b.build()?)
}

#[tauri::command]
pub async fn update_check(app: AppHandle, pending: State<'_, Pending>, proxy: String) -> CmdResult<Checked> {
    let seq = pending.seq.fetch_add(1, Ordering::SeqCst) + 1;
    // 出错也要记下序号（待安装的保持原样）：不然更早发起、晚返回的成功结果会盖掉
    let claim = || {
        let mut found = pending.found.lock().unwrap();
        found.0 = found.0.max(seq);
    };
    let checked = match updater(&app, &proxy) {
        Ok(u) => u.check().await,
        Err(e) => {
            claim();
            return Err(e.into());
        }
    };
    use tauri_plugin_updater::Error::{TargetNotFound, TargetsNotFound};
    let no_package = matches!(checked, Err(TargetNotFound(_) | TargetsNotFound(_)));
    let update = match checked {
        Ok(u) => u,
        Err(_) if no_package => None,
        // 连上了但发布源没给出版本清单（如 404：还没有正式发布的版本，草稿不算），对用户就是没有新版本
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => None,
        Err(e) => {
            claim();
            return Err(match e {
                tauri_plugin_updater::Error::Reqwest(err) => anyhow::anyhow!("连不上 GitHub：{err}。可以在下方填代理后重试"),
                e => anyhow::anyhow!("检查更新失败：{e}"),
            }
            .into());
        }
    };
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current: u.current_version.clone(),
        notes: u.body.clone().unwrap_or_default(),
        date: u.date.map(|d| d.date().to_string()),
    });
    let mut found = pending.found.lock().unwrap();
    if seq > found.0 {
        *found = (seq, update);
    }
    Ok(Checked { info, no_package })
}

/// 下载并安装，完成后重启。Windows 上安装程序会自己结束本进程，所有终端和对话随之断开
#[tauri::command]
/// version：界面上显示、用户点了安装的版本。待安装的不是它（几次检查交错返回，界面和后端留下的结果不一致）就不装，让用户重新检查
pub async fn update_install(app: AppHandle, version: String, on_progress: Channel<Progress>) -> CmdResult<()> {
    let update = app.state::<Pending>().found.lock().unwrap().1.clone().ok_or_else(|| anyhow::anyhow!("请先检查更新"))?;
    if update.version != version {
        return Err(anyhow::anyhow!("待安装的版本（{}）和显示的（{version}）不一致，请重新检查更新", update.version).into());
    }
    let mut downloaded = 0u64;
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk as u64;
                let _ = on_progress.send(Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| anyhow::anyhow!("下载或安装失败：{e}"))?;
    app.restart();
}

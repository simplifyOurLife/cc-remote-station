//! 图片：解码后重新编码再发，EXIF（拍摄时间、设备、GPS 定位）等元数据一律丢掉，方向按 EXIF 先转正；
//! 长边超过 MAX_SIDE 的缩小（云端也会缩到这个尺寸，提前缩省流量）。有透明通道出 PNG，否则出 JPEG。

use anyhow::{Context, Result, ensure};
use base64::Engine;
use std::path::Path;

/// 原图上限：重编码时会缩小，原图可以大些（手机原图常见 5~15MB）；不去元数据时原样发，限小一些
const MAX_BYTES: u64 = 30 * 1024 * 1024;
const MAX_RAW_BYTES: u64 = 5 * 1024 * 1024;
/// Claude 看图建议的最大长边，更大的云端也会缩
const MAX_SIDE: u32 = 1568;

/// 读图片，返回 (base64, mime)。strip 为 false 时原样发（用户在隐私页关掉了去元数据）
pub fn load(path: &Path, strip: bool) -> Result<(String, &'static str)> {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => anyhow::bail!("只支持 png / jpg / gif / webp：{}", path.display()),
    };
    let size = std::fs::metadata(path)?.len();
    let limit = if strip { MAX_BYTES } else { MAX_RAW_BYTES };
    ensure!(size <= limit, "图片过大（{size} 字节），上限 {}MB", limit / 1024 / 1024);
    let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
    if !strip {
        return Ok((b64(&std::fs::read(path)?), mime));
    }
    use image::{DynamicImage, ImageDecoder, ImageReader, codecs::jpeg::JpegEncoder, imageops::FilterType};
    let mut decoder = ImageReader::open(path)?.with_guessed_format()?.into_decoder().context("无法解码图片")?;
    let orientation = decoder.orientation()?;
    let mut img = DynamicImage::from_decoder(decoder).context("无法解码图片")?;
    img.apply_orientation(orientation);
    if img.width().max(img.height()) > MAX_SIDE {
        img = img.resize(MAX_SIDE, MAX_SIDE, FilterType::Lanczos3);
    }
    let mut buf = Vec::new();
    if img.color().has_alpha() {
        img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)?;
        Ok((b64(&buf), "image/png"))
    } else {
        JpegEncoder::new_with_quality(&mut buf, 88).encode_image(&img.to_rgb8())?;
        Ok((b64(&buf), "image/jpeg"))
    }
}

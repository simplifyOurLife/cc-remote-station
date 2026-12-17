//! 命令输出里的时间换到云主机时区：本机时区不随命令输出外露，对外看到的和 Claude 所在的云端环境一致。
//! 认这几种：YYYY-MM-DD / YYYY/M/D + 时间（可带周几、秒、小数、时区）、git 默认格式、整行只有一个时间（time /t、echo %time%），
//! 以及 systeminfo / Get-TimeZone 里的「(UTC+08:00) 北京…」。带前缀的孤立时间（a.rs:10:14）不动，免得误换。
//! 没带时区的按本机时间算，带了的按它自己的，结尾 Z 的已是 UTC 不动；格式、补零保持原样。
//! 中文的周几（dir 里的「周二」）去掉，免得露出系统语言；英文的照样换算。

use chrono::{Datelike, NaiveDate, NaiveDateTime, NaiveTime, TimeDelta, Timelike};
use regex::{Captures, Regex};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// 各主机的 UTC 偏移（分钟），建立端口映射时顺带取一次
static HOST_OFFSETS: LazyLock<Mutex<HashMap<String, i32>>> = LazyLock::new(Mutex::default);

/// 记下主机的时区，z 是云端 date +%z 的输出（+0800 / -0500）
pub fn set_host_offset(host_id: &str, z: &str) {
    if let Some(m) = parse_offset(z.trim()) {
        HOST_OFFSETS.lock().unwrap().insert(host_id.to_string(), m);
    }
}

/// 随便一台已知时区的主机（「试一试」预览用）
pub fn any_host() -> Option<String> {
    HOST_OFFSETS.lock().unwrap().keys().next().cloned()
}

/// 主机时区，如 +0000
pub fn zone_of(host_id: &str) -> Option<String> {
    HOST_OFFSETS.lock().unwrap().get(host_id).map(|&m| fmt_offset(m, false))
}

static YMD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(\d{4})([-/])(\d{1,2})([-/])(\d{1,2})(T| +)(?:(周[一二三四五六日]|星期[一二三四五六日]|Mon|Tue|Wed|Thu|Fri|Sat|Sun)( +))?(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:( ?)(Z|[+-]\d{2}:?\d{2})\b)?",
    )
    .unwrap()
});
static GIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) ([+-]\d{4})\b").unwrap()
});
static CLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^([ \t]*)(\d{1,2}):(\d{2})(?::(\d{2})([.,]\d+)?)?([ \t\r]*)$").unwrap());
static ZONE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\(UTC(?:[+-]\d{2}:\d{2})?\)[^\r\n]*").unwrap());
static NAMED_OFFSET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b((?:UTC|GMT) ?)([+-]\d{1,2}(?::?\d{2})?)\b").unwrap());
static BARE_OFFSET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)(^|[\s(=,'"])([+-]\d{2}:\d{2})($|[\s),'"])"#).unwrap());
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

pub struct TimeShift {
    /// 本机和云主机的 UTC 偏移（分钟）
    local: i32,
    remote: i32,
}

impl TimeShift {
    /// 主机时区还不知道或和本机相同时为 None
    pub fn for_host(host_id: &str) -> Option<Self> {
        let remote = *HOST_OFFSETS.lock().unwrap().get(host_id)?;
        let local = chrono::Local::now().offset().local_minus_utc() / 60;
        (local != remote).then_some(Self { local, remote })
    }

    /// count 累加换算处数
    pub fn apply(&self, text: &str, count: &mut usize) -> String {
        let mut hit = |s: Option<String>, c: &Captures| match s {
            Some(s) => {
                *count += 1;
                s
            }
            None => c[0].to_string(),
        };
        let t = YMD.replace_all(text, |c: &Captures| hit(self.ymd(c), c));
        let t = GIT.replace_all(&t, |c: &Captures| hit(self.git(c), c));
        let t = CLOCK.replace_all(&t, |c: &Captures| hit(self.clock(c), c));
        let zone = format!("(UTC{})", fmt_offset(self.remote, true));
        let t = ZONE_NAME.replace_all(&t, |c: &Captures| hit(Some(zone.clone()), c));
        // 单独出现的偏移（GMT+08:00、UTC+8、Get-Date -Format K 的 +08:00）：只换等于本机偏移的，别的时区原样留着
        let t = NAMED_OFFSET.replace_all(&t, |c: &Captures| hit(self.offset(&c[2]).map(|o| format!("{}{o}", &c[1])), c));
        BARE_OFFSET
            .replace_all(&t, |c: &Captures| hit(self.offset(&c[2]).map(|o| format!("{}{o}{}", &c[1], &c[3])), c))
            .into_owned()
    }

    /// 偏移等于本机的，按原来的写法换成云主机的
    fn offset(&self, z: &str) -> Option<String> {
        let digits: String = z.chars().filter(char::is_ascii_digit).collect();
        let (h, m) = match digits.len() {
            1 | 2 => (digits.parse::<i32>().ok()?, 0),
            4 => (digits[..2].parse::<i32>().ok()?, digits[2..].parse::<i32>().ok()?),
            _ => return None,
        };
        let min = if z.starts_with('-') { -(h * 60 + m) } else { h * 60 + m };
        if min != self.local {
            return None;
        }
        if digits.len() <= 2 {
            let (sign, a) = if self.remote < 0 { ('-', -self.remote) } else { ('+', self.remote) };
            return Some(if a % 60 == 0 { format!("{sign}{}", a / 60) } else { format!("{sign}{}:{:02}", a / 60, a % 60) });
        }
        Some(fmt_offset(self.remote, z.contains(':')))
    }

    /// 整行只有时间：按 24 小时取模
    fn clock(&self, c: &Captures) -> Option<String> {
        let (h, m): (i32, i32) = (c[2].parse().ok()?, c[3].parse().ok()?);
        if h > 23 || m > 59 {
            return None;
        }
        let total = (h * 60 + m + self.remote - self.local).rem_euclid(24 * 60);
        let hour = if c[2].len() == 2 { format!("{:02}", total / 60) } else { (total / 60).to_string() };
        let rest = c.get(4).map_or(String::new(), |s| format!(":{}{}", s.as_str(), c.get(5).map_or("", |f| f.as_str())));
        Some(format!("{}{hour}:{:02}{rest}{}", &c[1], total % 60, &c[6]))
    }

    fn ymd(&self, c: &Captures) -> Option<String> {
        let zone = c.get(14).map(|m| m.as_str());
        if zone == Some("Z") {
            return None;
        }
        let n = |i: usize| c.get(i).map_or(Some(0), |m| m.as_str().parse::<u32>().ok());
        let date = NaiveDate::from_ymd_opt(c[1].parse().ok()?, n(3)?, n(5)?)?;
        let time = NaiveTime::from_hms_opt(n(9)?, n(10)?, n(11)?)?;
        let from = match zone {
            Some(z) => parse_offset(z)?,
            None => self.local,
        };
        let dt = NaiveDateTime::new(date, time) + TimeDelta::minutes(i64::from(self.remote - from));
        // 原来补零的照样补零
        let pad = |i: usize, v: u32| if c[i].len() == 2 { format!("{v:02}") } else { v.to_string() };
        let mut out = format!("{}{}{}{}{}{}", dt.year(), &c[2], pad(3, dt.month()), &c[4], pad(5, dt.day()), &c[6]);
        if let (Some(w), Some(sp)) = (c.get(7), c.get(8)) {
            if w.as_str().is_ascii() {
                out += &dt.weekday().to_string();
                out += sp.as_str();
            }
        }
        out += &format!("{}:{:02}", pad(9, dt.hour()), dt.minute());
        if c.get(11).is_some() {
            out += &format!(":{:02}", dt.second());
        }
        if let Some(f) = c.get(12) {
            out += f.as_str();
        }
        if let Some(z) = zone {
            out += &c[13];
            out += &fmt_offset(self.remote, z.contains(':'));
        }
        Some(out)
    }

    fn git(&self, c: &Captures) -> Option<String> {
        let month = MONTHS.iter().position(|m| *m == &c[2])? as u32 + 1;
        let date = NaiveDate::from_ymd_opt(c[7].parse().ok()?, month, c[3].parse().ok()?)?;
        let time = NaiveTime::from_hms_opt(c[4].parse().ok()?, c[5].parse().ok()?, c[6].parse().ok()?)?;
        let dt = NaiveDateTime::new(date, time) + TimeDelta::minutes(i64::from(self.remote - parse_offset(&c[8])?));
        Some(format!(
            "{} {} {} {:02}:{:02}:{:02} {} {}",
            dt.weekday(),
            MONTHS[dt.month0() as usize],
            dt.day(),
            dt.hour(),
            dt.minute(),
            dt.second(),
            dt.year(),
            fmt_offset(self.remote, false)
        ))
    }
}

/// +0800 / +08:00 / -0500 → 分钟
fn parse_offset(z: &str) -> Option<i32> {
    let d: String = z.get(1..)?.chars().filter(char::is_ascii_digit).collect();
    let (h, m): (i32, i32) = (d.get(..2)?.parse().ok()?, d.get(2..4)?.parse().ok()?);
    match z.chars().next()? {
        '+' => Some(h * 60 + m),
        '-' => Some(-(h * 60 + m)),
        _ => None,
    }
}

fn fmt_offset(min: i32, colon: bool) -> String {
    let (sign, a) = if min < 0 { ('-', -min) } else { ('+', min) };
    format!("{sign}{:02}{}{:02}", a / 60, if colon { ":" } else { "" }, a % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shift() {
        let mut n = 0;
        let t = TimeShift { local: 480, remote: 0 };
        let mut s = |text: &str| t.apply(text, &mut n);
        assert_eq!(s("2026/12/02 周三  09:27    <DIR>          ."), "2026/12/02 01:27    <DIR>          .");
        assert_eq!(s("2026/12/02 星期三 05:00"), "2026/12/01 21:00");
        assert_eq!(s("2026-12-02 Wed 05:00"), "2026-12-01 Tue 21:00");
        assert_eq!(s("2026/12/2 9:27:05"), "2026/12/2 1:27:05");
        assert_eq!(s("2026-12-02 09:27:00 +0800 fix"), "2026-12-02 01:27:00 +0000 fix");
        assert_eq!(s("2026-12-02T09:27:00.123+08:00"), "2026-12-02T01:27:00.123+00:00");
        assert_eq!(s("2026-12-02T09:27:00Z"), "2026-12-02T09:27:00Z");
        assert_eq!(s("Date:   Wed Dec 2 05:27:00 2026 +0800"), "Date:   Tue Dec 1 21:27:00 2026 +0000");
        assert_eq!(s("2026-13-02 10:00 和 v1.2.3 10:00"), "2026-13-02 10:00 和 v1.2.3 10:00");
        let us = TimeShift { local: 480, remote: -300 };
        assert_eq!(us.apply("2026-12-02 09:27", &mut 0), "2026-12-01 20:27");
        assert_eq!(s(" 9:05\r\n10:14:05.12\na.rs:10:14"), " 1:05\r\n02:14:05.12\na.rs:10:14");
        assert_eq!(s("时区:           (UTC+08:00) 北京，重庆\n下一行"), "时区:           (UTC+00:00)\n下一行");
        assert_eq!(n, 10);
        assert_eq!(fmt_offset(-300, true), "-05:00");
        let mut n = 0;
        let mut s = |text: &str| t.apply(text, &mut n);
        assert_eq!(s("user.timezone = GMT+08:00"), "user.timezone = GMT+00:00");
        assert_eq!(s("UTC+8 和 GMT+0800 和 UTC-05:00"), "UTC+0 和 GMT+0000 和 UTC-05:00");
        assert_eq!(s("+08:00\r\n"), "+00:00\r\n");
        assert_eq!(s("offset: '+08:00', 10+08:00"), "offset: '+00:00', 10+08:00");
        assert_eq!(n, 5);
    }
}

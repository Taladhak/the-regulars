//! What the person asked for: options first, then the environment.

use crate::home::{parse_server, Watched};
use crate::tools;

pub const HELP: &str = "The Regulars: watch your mentischat agents work.

  the-regulars                                      mentischat on this machine
  the-regulars --server https://HOST:PORT           mentischat on another one

  --server ADDRESS   the mentischat to watch (default 127.0.0.1:9480)
  --ca-file PATH     trust a private certificate authority for --server
  --name NAME        this app's name on mentischat (default Viewer)
  --port PORT        where the page is served (default 9495)
  --no-open          do not open the page in the browser";

pub struct Config {
    pub watched: Watched,
    pub name: Option<String>,
    pub host: String,
    /// None when it is not a port number.
    pub port: Option<u16>,
    pub title: String,
    pub open: bool,
    /// The page is open to other computers, so it never says where a file is.
    pub shared: bool,
}

pub enum Asked {
    Help,
    Run(Box<Config>),
}

/// `env` gives a setting from the environment, or None when it is not set.
pub fn read(args: impl IntoIterator<Item = String>, env: impl Fn(&str) -> Option<String>) -> Result<Asked, String> {
    let (mut server, mut ca_file, mut name, mut port) = (None, None, None, None);
    let (mut no_open, mut help) = (false, false);
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (option, given) = match arg.split_once('=') {
            Some((o, v)) if arg.starts_with("--") => (o.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        let slot = match option.as_str() {
            "--server" => &mut server,
            "--ca-file" => &mut ca_file,
            "--name" => &mut name,
            "--port" => &mut port,
            flag => {
                let on = match flag {
                    "--no-open" => &mut no_open,
                    "--help" | "-h" => &mut help,
                    _ => return Err(format!("Unknown option '{option}'")),
                };
                if given.is_some() {
                    return Err(format!("Option '{option}' does not take a value"));
                }
                *on = true;
                continue;
            }
        };
        let value = match given {
            Some(v) => v,
            None => args.next().filter(|v| !(v.starts_with('-') && v.len() > 1)).ok_or(format!("Option '{option}' needs a value"))?,
        };
        *slot = Some(value);
    }
    if help {
        return Ok(Asked::Help);
    }
    let pick = |given: Option<String>, variable: &str| given.filter(|v| !v.is_empty()).or_else(|| env(variable).filter(|v| !v.is_empty()));
    let host = pick(None, "REGULARS_HOST").unwrap_or_else(|| "127.0.0.1".into());
    let server = pick(server, "MENTISCHAT_URL").unwrap_or_else(|| "127.0.0.1:9480".into());
    Ok(Asked::Run(Box::new(Config {
        watched: parse_server(&server, pick(ca_file, "MENTISCHAT_CA_FILE").as_deref())?,
        name: pick(name, "REGULARS_AGENT"),
        port: pick(port, "REGULARS_PORT").map_or(Some(9495), |p| p.trim().parse().ok()),
        title: pick(None, "REGULARS_TITLE").unwrap_or_else(|| "The Regulars".into()),
        open: !no_open,
        shared: !["127.0.0.1", "localhost", "::1"].contains(&host.as_str()),
        host,
    })))
}

/// Read from this process.
pub fn from_process() -> Result<Asked, String> {
    read(std::env::args().skip(1), tools::env)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(args: &[&str], env: &[(&str, &str)]) -> Result<Config, String> {
        let asked = read(args.iter().map(|a| a.to_string()), |k| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string()))?;
        match asked {
            Asked::Run(c) => Ok(*c),
            Asked::Help => Err("help".into()),
        }
    }

    #[test]
    fn defaults_options_and_environment() {
        let c = run(&[], &[]).unwrap();
        assert_eq!((c.watched.label.as_str(), c.port, c.host.as_str(), c.title.as_str(), c.open, c.name), ("127.0.0.1:9480", Some(9495), "127.0.0.1", "The Regulars", true, None));
        let c = run(&["--port=0", "--name", "Eye", "--no-open"], &[("REGULARS_PORT", "7"), ("REGULARS_AGENT", "Other"), ("MENTISCHAT_URL", "localhost:9")]).unwrap();
        assert_eq!((c.port, c.name.as_deref(), c.open, c.watched.label.as_str()), (Some(0), Some("Eye"), false, "127.0.0.1:9"));
        let c = run(&["--name", ""], &[("REGULARS_PORT", "7"), ("REGULARS_AGENT", "Other")]).unwrap();
        assert_eq!((c.port, c.name.as_deref()), (Some(7), Some("Other")), "an empty one counts as not given");
        assert_eq!(run(&["--port", "x"], &[]).unwrap().port, None);
    }

    #[test]
    fn a_page_for_other_computers_is_shared() {
        for (host, shared) in [("", false), ("localhost", false), ("127.0.0.1", false), ("::1", false), ("127.1", true), ("0.0.0.0", true), ("::", true)] {
            assert_eq!(run(&[], &[("REGULARS_HOST", host)]).unwrap().shared, shared, "{host}");
        }
    }

    #[test]
    fn what_it_does_not_know_it_refuses() {
        for bad in [vec!["--nope"], vec!["--claude-code"], vec!["page"], vec!["--port"], vec!["--port", "--no-open"], vec!["--no-open=yes"], vec!["-x"], vec!["--server", "ftp://x"]] {
            assert!(run(&bad, &[]).is_err(), "{bad:?}");
        }
        assert_eq!(run(&["-h", "--port", "1"], &[]).err().unwrap(), "help");
    }
}

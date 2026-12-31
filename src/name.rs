//! Getting the app a name on mentischat without ever asking the person, and
//! without ever taking a name from another agent.

// A `Trouble` carries mentischat's whole answer. There are few of them.
#![allow(clippy::result_large_err)]

use std::collections::VecDeque;

use serde_json::Value;

use crate::client::{MentisClient, Trouble};
use crate::tools;

const NAMES: [&str; 4] = ["Viewer", "Regulars", "Watcher", "Lookout"];
const MAX_TRIES: usize = 8;

pub struct Named {
    pub name: String,
    /// The first name, when mentischat says it belongs to someone else.
    pub lost: Option<String>,
}

/// `first`: the name to try before the others: the one saved from an earlier
/// run, or the one the person chose. `only`: no other is tried.
pub async fn take_name(client: &MentisClient, about: &Value, first: Option<&str>, only: bool) -> Result<Named, Trouble> {
    let own = first.filter(|f| !f.is_empty());
    let mut queue: VecDeque<String> = own.into_iter().chain(NAMES.into_iter().filter(|_| !only)).map(String::from).collect();
    // In lower case, in the order they were tried.
    let mut tried: Vec<String> = Vec::new();
    let mut refusal = Value::Null;
    while tried.len() < MAX_TRIES {
        let Some(name) = queue.pop_front() else { break };
        let key = tools::lower(&name);
        if tried.contains(&key) {
            continue;
        }
        tried.push(key);
        let mut args = about.as_object().cloned().unwrap_or_default();
        args.insert("agent".into(), name.as_str().into());
        match client.ask("register", args.into(), 0).await {
            Ok(me) => {
                // As mentischat spells it.
                let name = Some(tools::text(&me["agent"])).filter(|n| !n.is_empty()).unwrap_or(name);
                // The first name is always tried first, so a second try means it was refused.
                return Ok(Named { name, lost: own.filter(|_| tried.len() > 1).map(String::from) });
            }
            Err(e) if e.code == "name_taken" || e.code == "proof_required" => {
                if !only {
                    queue.extend(e.body["suggestions"].as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from));
                }
                refusal = e.body;
            }
            Err(e) => return Err(e),
        }
    }
    let message = if only {
        // `only` is for a name the app already had, so there is one.
        format!("mentischat no longer accepts this app as {}. Start the app again to give it a new name.", first.unwrap_or_default())
    } else {
        format!("mentischat refused every name this app tried ({}). Start the app with --name and a name of your own.", tried.join(", "))
    };
    Err(Trouble { body: refusal, permanent: true, ..Trouble::new("no_name", message) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::tests::Scene;
    use serde_json::json;

    fn taken(suggestions: Value) -> Value {
        json!({ "error": "name_taken", "message": "taken", "suggestions": suggestions })
    }
    fn is(name: &str) -> Value {
        json!({ "agent": name })
    }

    /// What came of it, and the names that were asked for.
    async fn take(replies: &[Value], first: Option<&str>, only: bool) -> (Result<(String, Option<String>), Trouble>, Vec<String>) {
        let s = Scene::new();
        let client = s.start(s.saying(replies)).await;
        let about = json!({ "harness_name": "the-regulars", "description": "Watch-only" });
        let got = take_name(&client, &about, first, only).await.map(|n| (n.name, n.lost));
        client.stop().await;
        let names = s.asked().iter().map(|q| {
            let args = &q["params"]["arguments"];
            let name = args["agent"].as_str().unwrap().to_string();
            assert_eq!((&q["params"]["name"], args), (&json!("register"), &json!({ "harness_name": "the-regulars", "description": "Watch-only", "agent": name })));
            name
        }).collect();
        (got, names)
    }

    #[tokio::test]
    async fn the_first_name_that_is_free() {
        let no = || taken(json!([]));
        let some = |s: &str| Some(s.to_string());
        for (replies, first, name, lost, asked) in [
            (vec![is("Viewer")], None, "Viewer", None, vec!["Viewer"]),
            // As mentischat spells it, which doesn't count as lost.
            (vec![is("Eye")], Some("eye"), "Eye", None, vec!["eye"]),
            (vec![is("Viewer")], Some(""), "Viewer", None, vec!["Viewer"]),
            // Without a first name none is lost.
            (vec![no(), no(), is("Watcher")], None, "Watcher", None, vec!["Viewer", "Regulars", "Watcher"]),
            (vec![no(), is("Viewer")], Some("Eye"), "Viewer", some("Eye"), vec!["Eye", "Viewer"]),
            (vec![json!({ "error": "proof_required" }), is("Viewer")], Some("Eye"), "Viewer", some("Eye"), vec!["Eye", "Viewer"]),
            // One of its own names as the first is not asked for twice.
            (vec![no(), is("Regulars")], Some("vIEWER"), "Regulars", some("vIEWER"), vec!["vIEWER", "Regulars"]),
            // Suggestions come after the app's own names, each once.
            (vec![taken(json!(["Ada", "watcher", 5, null])), taken(json!(["ADA", "Bo"])), no(), no(), no(), is("Bo")], None, "Bo", None, vec!["Viewer", "Regulars", "Watcher", "Lookout", "Ada", "Bo"]),
        ] {
            let (got, names) = take(&replies, first, false).await;
            assert_eq!((got.unwrap(), names), ((name.to_string(), lost), asked.into_iter().map(String::from).collect()), "{first:?}");
        }
    }

    #[tokio::test]
    async fn gives_up_after_eight() {
        let mut replies = vec![taken(json!(["A", "B", "C", "D", "E", "F"])); 7];
        replies.push(json!({ "error": "proof_required", "last": true }));
        replies.push(is("Ninth"));
        let (got, names) = take(&replies, Some("Éva"), false).await;
        let e = got.unwrap_err();
        assert_eq!(names, ["Éva", "Viewer", "Regulars", "Watcher", "Lookout", "A", "B", "C"]);
        assert_eq!(e.message, "mentischat refused every name this app tried (éva, viewer, regulars, watcher, lookout, a, b, c). Start the app with --name and a name of your own.");
        assert_eq!((e.code.as_str(), e.permanent, &e.body), ("no_name", true, &json!({ "error": "proof_required", "last": true })));
        // Or earlier, when there are no more to try.
        let (got, names) = take(&vec![json!({ "error": "name_taken" }); 5], None, false).await;
        assert_eq!((got.unwrap_err().message.contains("(viewer, regulars, watcher, lookout)"), names.len()), (true, 4));
    }

    #[tokio::test]
    async fn only_that_name() {
        assert_eq!(take(&[is("Eye")], Some("Eye"), true).await.0.unwrap(), ("Eye".into(), None));
        let (got, names) = take(&[taken(json!(["Ada"])), is("Ada")], Some("Eye"), true).await;
        let e = got.unwrap_err();
        assert_eq!(names, ["Eye"]);
        assert_eq!((e.code.as_str(), e.message.as_str(), e.permanent), ("no_name", "mentischat no longer accepts this app as Eye. Start the app again to give it a new name.", true));
        assert_eq!(e.body, taken(json!(["Ada"])));
    }

    #[tokio::test]
    async fn other_trouble_is_passed_on() {
        let (got, names) = take(&[taken(json!([])), json!({ "error": "rate_limited", "message": "slow down" })], Some("Eye"), false).await;
        let e = got.unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str(), e.permanent, names.len()), ("rate_limited", "slow down", false, 2));
    }
}

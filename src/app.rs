//! What the parts of the program share.
//!
//! There is one lock, `App::state`. It is only held for a moment, never across
//! an `.await`. Whoever changes what the page shows also tells the pages while
//! holding it, so a page that opens gets everything exactly once: what is known
//! now, and then each change, in the order they happened.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::config::Config;
use crate::home::Home;
use crate::tools;
use crate::view::{About, View};
use crate::web::Pages;

pub struct App {
    pub cfg: Config,
    pub home: Home,
    state: Mutex<State>,
}

pub struct State {
    pub view: View,
    pub pages: Pages,
}

impl App {
    pub fn new(cfg: Config, home: Home) -> Arc<App> {
        let view = View::new(&home.life());
        Arc::new(App { cfg, home, state: Mutex::new(State { view, pages: Pages::default() }) })
    }

    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn about(&self) -> About<'_> {
        About { title: &self.cfg.title, server: &self.cfg.watched.label }
    }

    /// Changes what is known, and tells the pages if that shows.
    pub fn change<T>(&self, how: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.lock();
        let out = how(&mut state);
        self.publish(&mut state);
        out
    }

    /// Tells the pages the state, if it is not what they were told last.
    pub fn publish(&self, state: &mut State) {
        let now = state.view.snapshot(&self.about(), tools::now_ms());
        state.pages.publish_state(&now);
    }
}

//! Volta supplies absolute pointer positions and button states. Use relative
//! motion only after an explicit play gesture, with right drag as fallback.
#[cfg(not(target_arch = "wasm32"))]
mod platform {
    use volta_sdl::everything::*;
    pub fn lock(enabled: bool) -> bool {
        // SAFETY: Volta calls Stage on SDL's main thread. Never retain a
        // window pointer beyond this call or change another window's mode.
        unsafe {
            let window = SDL_GetKeyboardFocus();
            !window.is_null() && SDL_SetWindowRelativeMouseMode(window, enabled)
        }
    }
    pub fn locked() -> bool {
        unsafe {
            let window = SDL_GetKeyboardFocus();
            !window.is_null() && SDL_GetWindowRelativeMouseMode(window)
        }
    }
    pub fn delta() -> (f32, f32) {
        let (mut x, mut y) = (0., 0.);
        // SAFETY: SDL writes two floats synchronously.
        unsafe {
            SDL_GetRelativeMouseState(&mut x, &mut y);
        }
        (x, y)
    }
    pub fn init() {}
}
#[cfg(target_arch = "wasm32")]
mod platform {
    use std::cell::Cell;
    use wasm_bindgen::prelude::wasm_bindgen;
    use wasm_bindgen::{JsCast, closure::Closure};
    // Older hosts return void, newer ones may reject a promise.
    #[wasm_bindgen(
        inline_js = "export function tryLock(canvas) { try { canvas.requestPointerLock?.()?.catch?.(()=>{}); } catch {} }"
    )]
    extern "C" {
        #[wasm_bindgen(js_name=tryLock)]
        fn try_lock(canvas: &web_sys::Element);
    }
    thread_local! {static MOTION:Cell<(f32,f32)>=const{Cell::new((0.,0.))};}
    fn document() -> web_sys::Document {
        web_sys::window().unwrap().document().unwrap()
    }
    pub fn init() {
        let handler = Closure::<dyn FnMut(web_sys::MouseEvent)>::new(|e: web_sys::MouseEvent| {
            if locked() {
                MOTION.with(|m| {
                    let (x, y) = m.get();
                    m.set((x + e.movement_x() as f32, y + e.movement_y() as f32));
                });
            }
        });
        document()
            .add_event_listener_with_callback("mousemove", handler.as_ref().unchecked_ref())
            .unwrap();
        handler.forget();
    }
    pub fn lock(enabled: bool) -> bool {
        let doc = document();
        if enabled {
            if let Ok(Some(canvas)) = doc.query_selector("canvas") {
                try_lock(&canvas)
            }
        } else if locked() {
            doc.exit_pointer_lock()
        }
        locked()
    }
    pub fn locked() -> bool {
        document().pointer_lock_element().is_some()
    }
    pub fn delta() -> (f32, f32) {
        MOTION.with(|m| m.replace((0., 0.)))
    }
}
pub use platform::*;

//! ABI v2. A dedicated worker owns one instance, one input and one result.
//! No host callbacks and no raw pointer dereferences.
use crate::{parse, Error, Mesh};
use std::cell::RefCell;

#[derive(Default)]
struct State {
    input: Vec<u8>,
    mesh: Mesh,
}
thread_local! {static STATE: RefCell<State> = RefCell::default();}

#[no_mangle]
pub extern "C" fn step_input_v2(size: usize) -> *mut u8 {
    if size == 0 || size > 24 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    STATE.with_borrow_mut(|s| {
        s.mesh = Mesh::default();
        s.input.resize(size, 0);
        s.input.as_mut_ptr()
    })
}
#[no_mangle]
pub extern "C" fn step_parse_v2() -> u32 {
    STATE.with_borrow_mut(|s| {
        let input = std::mem::take(&mut s.input);
        match parse(&input) {
            Ok(mesh) => {
                s.mesh = mesh;
                0
            }
            Err(Error::Limit) => 1,
            Err(Error::Unsupported) => 2,
            Err(Error::Invalid) => 3,
            Err(Error::Incomplete) => 4,
        }
    })
}
#[no_mangle]
pub extern "C" fn step_count() -> usize {
    STATE.with_borrow(|s| s.mesh.indices.len())
}
#[no_mangle]
pub extern "C" fn step_positions() -> *const [f32; 3] {
    STATE.with_borrow(|s| s.mesh.positions.as_ptr())
}
#[no_mangle]
pub extern "C" fn step_normals() -> *const [f32; 3] {
    STATE.with_borrow(|s| s.mesh.normals.as_ptr())
}
#[no_mangle]
pub extern "C" fn step_indices() -> *const u32 {
    STATE.with_borrow(|s| s.mesh.indices.as_ptr())
}

#[no_mangle]
pub extern "C" fn step_colours() -> *const [f32; 3] {
    STATE.with_borrow(|s| {
        if s.mesh.colours.is_empty() {
            std::ptr::null()
        } else {
            s.mesh.colours.as_ptr()
        }
    })
}

#[no_mangle]
pub extern "C" fn step_opacities() -> *const f32 {
    STATE.with_borrow(|s| {
        if s.mesh.opacities.is_empty() {
            std::ptr::null()
        } else {
            s.mesh.opacities.as_ptr()
        }
    })
}

#[no_mangle]
pub extern "C" fn step_materials() -> *const [f32; 2] {
    STATE.with_borrow(|s| {
        if s.mesh.materials.is_empty() {
            std::ptr::null()
        } else {
            s.mesh.materials.as_ptr()
        }
    })
}

#[no_mangle]
pub extern "C" fn step_vertices() -> usize {
    STATE.with_borrow(|s| s.mesh.positions.len())
}
#[no_mangle]
pub extern "C" fn step_instances() -> *const [f32; 20] {
    STATE.with_borrow(|s| s.mesh.instances.as_ptr())
}
#[no_mangle]
pub extern "C" fn step_instance_count() -> usize {
    STATE.with_borrow(|s| s.mesh.instances.len())
}

// Optional inspection metadata. Preserve u32 ids even beyond f32 precision.
#[no_mangle]
pub extern "C" fn step_bodies() -> *const [u32; 4] {
    STATE.with_borrow(|s| s.mesh.bodies.as_ptr())
}

#[no_mangle]
pub extern "C" fn step_body_count() -> usize {
    STATE.with_borrow(|s| s.mesh.bodies.len())
}

#[no_mangle]
pub extern "C" fn step_face_ranges() -> *const [u32; 4] {
    STATE.with_borrow(|s| s.mesh.face_ranges.as_ptr())
}

#[no_mangle]
pub extern "C" fn step_face_count() -> usize {
    STATE.with_borrow(|s| s.mesh.face_ranges.len())
}

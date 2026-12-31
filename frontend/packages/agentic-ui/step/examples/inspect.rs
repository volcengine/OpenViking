use std::io::Read;

fn main() -> std::io::Result<()> {
    for path in std::env::args().skip(1) {
        let mut data = Vec::new();
        std::fs::File::open(path)?
            .take(24 * 1024 * 1024 + 1)
            .read_to_end(&mut data)?;
        let now = std::time::Instant::now();
        match ov_step_preview::parse(&data) {
            Ok(m) => println!(
                "OK {} stored faces {} stored triangles {} displayed bodies {:?}",
                m.faces,
                m.indices.len() / 3,
                m.bodies.len(),
                now.elapsed()
            ),
            Err(e) => println!("error {e:?} {:?}", now.elapsed()),
        }
    }
    Ok(())
}

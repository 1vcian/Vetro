//! Boot-image preparation and Ethernet for the local QEMU machine.
//! The network pipe carries one kind byte, a big-endian u32 size and the payload.
//!
//! Kinds Connect writes (stdin):
//! - 0: an Ethernet frame from QEMU; 1: a relay frame from the gateway's lane;
//!   2 (empty): a tick; 3 (one byte): the lane is up (1) or down (0).
//! - 4, 5, 6: open, poll and close of the page's adb connection to the guest's
//!   port 5555 (the body: bytes for adbd, at most 32 KiB); 4 and 6 drop the
//!   connection held before.
//! - 9, 10, 11: the same for Connect's own adb connection (ADR 0081
//!   amendment: the rotation's stream), independent of 4 to 6. Only for a
//!   helper whose `features` lists `system-adb`; an older one exits on them.
//!
//! Kinds the helper writes (stdout):
//! - 0: an Ethernet frame for QEMU; 1: a relay frame for the lane;
//!   8: an event line (DNS, connections) as text.
//! - 4 (the answer to 4 to 6) and 9 (to 9 to 11): the connection's state
//!   (0 closed, 1 connecting, 2 open), the bytes of the body taken (u32), then
//!   the bytes adbd sent.
use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::Instant;
use vetro_machine::android::{BootImage, BootOptions, VendorBoot, assemble};
use vetro_net::{EventKind, Frame, HostConnState, NetConfig, Side, Sinkhole, Stack, Uplink, VirtualTime};

fn boot(dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let boot = fs::read(dir.join("boot.img"))?;
    let vendor = fs::read(dir.join("vendor_boot.img"))?;
    let init = fs::read(dir.join("init_boot.img"))?;
    let opts = BootOptions {
        params: "nokaslr androidboot.lcd_density=160 androidboot.serialno=VETROTABLET1 androidboot.hardware.sku=tablet"
            .into(),
        ..Default::default()
    };
    let image = assemble(
        &BootImage::parse(&boot)?,
        Some(&VendorBoot::parse(&vendor)?),
        Some(&BootImage::parse(&init)?),
        &opts,
    )?;
    fs::write(dir.join("Image"), image.kernel)?;
    fs::write(dir.join("initrd"), image.initrd)?;
    fs::write(dir.join("cmdline"), image.cmdline)?;
    Ok(())
}

fn send(out: &mut impl Write, kind: u8, data: &[u8]) -> io::Result<()> {
    out.write_all(&[kind])?;
    out.write_all(&(data.len() as u32).to_be_bytes())?;
    out.write_all(data)
}

fn network() -> io::Result<()> {
    let mut stack = Stack::new(NetConfig::default(), Uplink::new(Sinkhole::new(Default::default())));
    let start = Instant::now();
    let mut input = io::stdin().lock();
    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut data = vec![0; 65536];
    let mut header = [0; 5];
    // The page's adb connection (kinds 4 to 6) and Connect's own (9 to 11).
    let mut adb = [None, None];
    let mut reply = vec![0; 32773];
    while input.read(&mut header[..1])? == 1 {
        input.read_exact(&mut header[1..])?;
        let n = u32::from_be_bytes(header[1..].try_into().unwrap()) as usize;
        let buf = data.get_mut(..n).ok_or(io::ErrorKind::InvalidData)?;
        input.read_exact(buf)?;
        let now = VirtualTime(start.elapsed().as_micros() as u64);
        match header[0] {
            0 => stack.receive(now, buf),
            1 => {
                if let Some((Side::Gateway, frame)) = Frame::decode(buf) {
                    stack.upstream_mut().input(frame);
                }
            }
            2 if n == 0 => (),
            3 if n == 1 => {
                if buf[0] == 0 {
                    stack.upstream_mut().input(Frame::Down);
                }
                stack.upstream_mut().input(Frame::Online(buf[0] != 0));
            }
            4..=6 | 9..=11 => {
                let (slot, op, answer) =
                    if header[0] <= 6 { (0, header[0] - 4, 4) } else { (1, header[0] - 9, 9) };
                let adb = &mut adb[slot];
                if op != 1
                    && let Some(id) = adb.take()
                {
                    stack.host_release(id);
                }
                if op == 0 {
                    *adb = stack.host_connect(5555);
                }
                let mut accepted = 0;
                let mut received = 0;
                reply[0] = 0;
                if let Some(id) = *adb {
                    accepted = stack.host_send(id, buf);
                    received = stack.host_recv(id, &mut reply[5..]);
                    if let Some(info) = stack.host_conn(id) {
                        reply[0] = match info.state {
                            HostConnState::Connecting => 1,
                            HostConnState::Open if !info.guest_eof => 2,
                            _ => 0,
                        };
                    }
                }
                reply[1..5].copy_from_slice(&(accepted as u32).to_be_bytes());
                send(&mut out, answer, &reply[..5 + received])?;
            }
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
        stack.poll(now);
        while let Some(frame) = stack.pop_frame() {
            send(&mut out, 0, &frame)?;
        }
        for frame in stack.upstream_mut().take_outbox() {
            send(&mut out, 1, &frame.encode_from(Side::Machine))?;
        }
        for event in stack.take_events() {
            let text = match event.kind {
                EventKind::DnsQuery { name, qtype, .. } => format!("DNS {name} (type {qtype})"),
                EventKind::TcpOpen { flow, .. } => format!("TCP {} → {}", flow.guest, flow.remote),
                EventKind::UdpOpen { flow, .. } => format!("UDP {} → {}", flow.guest, flow.remote),
                EventKind::Dhcp { message, ip, .. } => format!("DHCP {message:?} {ip}"),
                _ => continue,
            };
            send(&mut out, 8, format!("{} ms  {text}", event.at.0 / 1000).as_bytes())?;
        }
        out.flush()?;
    }
    Ok(())
}

fn inspect(op: &str) -> Result<(), Box<dyn std::error::Error>> {
    use vetro_analysis::net::{Direction, NetworkAnalysis, capture, pcapng, view};
    let mut input = io::stdin().lock();
    let mut frames = Vec::new();
    let mut header = [0u8; 13];
    while input.read(&mut header[..1])? == 1 {
        input.read_exact(&mut header[1..])?;
        let at_us = u64::from_be_bytes(header[1..9].try_into()?);
        let size = u32::from_be_bytes(header[9..].try_into()?) as usize;
        if size > 65536 {
            return Err("invalid frame length".into());
        }
        let mut data = vec![0; size];
        input.read_exact(&mut data)?;
        let dir = if header[0] == 0 { Direction::FromGuest } else { Direction::ToGuest };
        frames.push(capture::Frame { at_us, dir, data });
    }
    if op == "pcapng" {
        io::stdout().write_all(&pcapng::write(&frames, &Default::default()))?;
    } else {
        let model = NetworkAnalysis::from_frames(&frames);
        let result = match op {
            "requests" => view::requests_json(&model),
            "har" => model.to_har(&Default::default()),
            index => model
                .http
                .get(index.parse::<usize>()?)
                .map(view::exchange_json)
                .unwrap_or_else(|| "null".into()),
        };
        io::stdout().write_all(result.as_bytes())?;
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    match args.next().and_then(|s| s.into_string().ok()).as_deref() {
        Some("boot") => boot(Path::new(&args.next().ok_or("missing image directory")?)),
        Some("inspect") => inspect(&args.next().ok_or("missing inspection operation")?.to_string_lossy()),
        Some("network") => Ok(network()?),
        // What this helper can do, one word per line: Connect asks before it
        // uses a later addition (a helper built from older sources has no
        // `features` and exits with an error).
        Some("features") => {
            println!("system-adb");
            Ok(())
        }
        _ => Err("expected boot DIRECTORY, network or features".into()),
    }
}

# Running in production

Limits and measurements for servers that hold many peer connections. The numbers
come from Linux x64 with 4 cores and Node.js 22, with all peers on one machine.
Expect different values on other hardware, and measure your own workload.

## What a connection costs

| Resource                              | Measured                                                    |
| ------------------------------------- | ----------------------------------------------------------- |
| Memory for each peer                  | About 280 KB with one channel, of which 15 KB is JavaScript |
| Memory for each channel               | 9 to 18 KB more                                             |
| File descriptors                      | One UDP socket for each peer with one network interface     |
| Threads                               | About 20 for the whole process, whatever the peer count     |
| New connections                       | 500 to 570 per second                                       |
| CPU, 1,000 idle peers                 | About 2% of one core                                        |
| CPU, 3,000 idle peers                 | About 8% of one core                                        |
| CPU, 1,000 peers, 5,000 msg/s echoed  | 41 to 44% of one core                                       |
| CPU, 1,000 peers, 20,000 msg/s echoed | 142 to 149% of one core                                     |

Idle peers cost little, so traffic decides how many peers one process can serve.
JavaScript runs on one thread, and one other thread reads the sockets of all
peers. Run several processes before either of them reaches a full core.

Raise the file descriptor limit (`ulimit -n`, or `LimitNOFILE` in systemd) above
the number of peers you expect.

After connections close, glibc can keep freed memory, so resident memory settles
at a higher level instead of returning to its start. In 10,000 connect and
disconnect cycles it levelled off at about 145 MB. Set `MALLOC_ARENA_MAX=2` in the
environment to lower that level.

## Backpressure

`send()` accepts up to 64 MiB of waiting messages for each channel, then throws
`OperationError`. Watch `bufferedAmount` and wait for `bufferedamountlow` well
before that. The limit includes what SCTP still has to send, so it also holds when
the network stalls. The queue charges 64 bytes per message in addition to its
payload. Small messages use more memory than that: a queue full of one-byte messages
took about 150 MiB, and one full of 1 KiB messages about 75 MiB.
A Blob read also delays later sends on that channel. Bound bursts by message count
as well as bytes because empty messages do not increase `bufferedAmount`.

If your message handlers are slower than the sender, the package stops reading
from that peer once 16 MiB of messages wait, in either the native or the
JavaScript queue. The sender then sees its `bufferedAmount` stay high. No reliable
message is lost, and other peers are not affected. All channels of the slow peer
wait together. Plan for about 36 MiB for each slow peer.

Add a `datachannel` listener before you connect. Channels that arrive without one
wait for it, but closed channels do not wait forever: one without messages is
dropped at once, and the oldest others are dropped with their messages when 16 MiB
wait. Messages on open channels that nobody listens for are kept and can pause the
peer. If you do not expect channels from the peer, close them in a listener.

## Channels

One side can open 512 channels on a peer without choosing their ids, because each
side uses half of the 1,024 streams. Closed channels free their stream.

About one in a thousand channels in Chrome fires `open` and then shows the
`readyState` `"connecting"` for good, also between two Chrome pages. `send()` in the
page then throws. Create a new channel in that case.

## Network loss and outages

A single connection reached 70 to 100 MB/s without loss on one machine. SCTP slows
down sharply when packets are lost. With 50 ms round trip time on a 100 Mbit/s
link, one connection reached:

| Packet loss | Throughput |
| ----------- | ---------- |
| 0%          | 6.5 MB/s   |
| 1%          | 0.27 MB/s  |
| 5%          | 0.11 MB/s  |

When a peer stops responding, `connectionState` becomes `disconnected` after 3 to
9 seconds and `failed` after about 30 seconds. If the network returns before that,
the connection continues and reliable messages arrive in order. Delivery can take
up to 10 more seconds to resume. Close peers that reach `failed`.

## Shutting down

Call `close()` on every peer before the process ends. Connected peers close in
well under a second. Peers whose remote side has vanished can delay the exit by up
to 5 seconds in total, whatever their number, so give the process at least 10
seconds between `SIGTERM` and `SIGKILL`.

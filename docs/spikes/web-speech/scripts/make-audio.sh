#!/bin/bash
# Generates every test input for the spike with macOS `say` + ffmpeg (nothing downloaded).
#   site/media/speech60.*   ~58 s passage (sentences, numbers, names) in many containers/codecs
#   site/media/long11.m4a   ~11 min: the passage read by 11 different voices, each prefixed with
#                           "This is section number N." so dropped/duplicated chunks are easy to spot
# The reference text is the same passage the native (Mac app) speech spike used, so numbers compare.
set -euo pipefail
cd "$(dirname "$0")/.."
M=site/media; T=$(mktemp -d)
cat > $M/ref_en.txt <<'TXT'
Good morning everyone, and welcome to the quarterly planning meeting. My name is Margaret Okafor, and I am joined today by Daniel Whitaker and Priya Raman from the Seattle office.
First, the numbers. Revenue for the third quarter was four point seven million dollars, up twelve percent from last year. We shipped three hundred and forty two orders in September alone.
Second, the schedule. The new warehouse in Portland opens on October fifteenth, twenty twenty six. Please send your travel receipts to Daniel before Friday at five thirty.
Third, a reminder about the kitchen renovation. The contractor, Mister Alvarez, quoted eighteen thousand five hundred dollars for the cabinets and the granite countertop.
Finally, the password for the guest wifi network is blue giraffe ninety nine. If you have questions about the budget spreadsheet or the photosynthesis experiment for the school science fair, call me at five five five, zero one four two.
Thank you all, and have a wonderful weekend.
TXT
say -v Samantha -o $T/s.aiff -f $M/ref_en.txt
FF="ffmpeg -hide_banner -loglevel error -y"
$FF -i $T/s.aiff -ar 44100 -ac 2 $M/speech60.wav
$FF -i $M/speech60.wav -c:a libmp3lame -b:a 128k $M/speech60.mp3
$FF -i $M/speech60.wav -c:a aac -b:a 96k $M/speech60.m4a
$FF -i $M/speech60.wav -c:a flac $M/speech60.flac
$FF -i $M/speech60.wav -c:a libvorbis -q:a 4 $M/speech60.ogg 2>/dev/null || $FF -i $M/speech60.wav -c:a vorbis -strict -2 -ac 2 $M/speech60.ogg
$FF -i $M/speech60.wav -c:a libopus -b:a 48k $M/speech60.opus
# video containers with an audio track (tiny testsrc picture)
$FF -f lavfi -i testsrc=size=320x240:rate=15 -i $M/speech60.wav -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart $M/speech60.mp4
$FF -f lavfi -i testsrc=size=320x240:rate=15 -i $M/speech60.wav -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 96k $M/speech60.mov
$FF -f lavfi -i testsrc=size=320x240:rate=15 -i $M/speech60.wav -shortest -c:v libvpx-vp9 -b:v 200k -c:a libopus -b:a 48k $M/speech60.webm
$FF -f lavfi -i testsrc=size=320x240:rate=15 -t 5 -c:v libx264 -pix_fmt yuv420p -an $M/noaudio.mp4
# long file
i=0; : > $T/list.txt
for v in Samantha Daniel Karen Rishi Fred Kathy Ralph "Eddy (English (US))" "Flo (English (UK))" "Reed (English (US))" "Grandma (English (US))"; do
  i=$((i+1))
  { echo "This is section number $i."; cat $M/ref_en.txt; } > $T/t$i.txt
  say -v "$v" -o $T/p$i.aiff -f $T/t$i.txt
  $FF -i $T/p$i.aiff -af apad=pad_dur=1.5 -ar 44100 -ac 1 $T/p$i.wav
  echo "file '$T/p$i.wav'" >> $T/list.txt
done
$FF -f concat -safe 0 -i $T/list.txt -c:a aac -b:a 64k $M/long11.m4a
$FF -i $M/long11.m4a -ar 16000 -ac 1 $M/long11_16k.wav
rm -rf $T
for f in $M/*; do printf "%-28s %8s bytes  " "$(basename $f)" "$(stat -f%z "$f")"; ffprobe -v error -show_entries format=duration -of csv=p=0 "$f" 2>/dev/null || echo; done

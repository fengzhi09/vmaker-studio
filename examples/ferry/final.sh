set -euo pipefail
test "$(ffprobe -v error -show_entries stream=nb_frames -of csv=p=0 画面.mp4)" -eq 2490
ffmpeg -v warning -nostdin -y -i 画面.mp4 -i sound.wav -filter_threads 5 -vf "fade=in:s=0:n=17,fade=out:s=2452:n=37,ass=film.ass" -c:v libx264 -crf 17 -preset fast -threads 12 -pix_fmt yuv420p -c:a aac -b:a 224k -metadata title="多等一分钟 · 三维动画版" -metadata:s:a:0 language=zho -movflags +faststart -progress finish-log 多等一分钟-三维动画版.mp4

set -euo pipefail
bash build
./run 2560 2490 30 | ffmpeg -hide_banner -nostdin -v warning -y -f rawvideo -s 2560x1440 -pixel_format rgb24 -framerate 30 -i - -filter_threads 6 -vf "scale=1920:1080:flags=lanczos:out_color_matrix=bt709,format=yuv420p" -color_primaries bt709 -color_trc bt709 -colorspace bt709 -c:v libx264 -preset veryfast -crf 14 -threads 8 -progress encode-step 画面.mp4
ffprobe -v error -show_entries stream=width,height,r_frame_rate,nb_frames,duration -of compact 画面.mp4
test "$(ffprobe -v error -show_entries stream=nb_frames -of csv=p=0 画面.mp4)" -eq 2490

set -euo pipefail
movie=多等一分钟-三维动画版.mp4
ffprobe -v error -count_frames -show_entries stream=codec_name,width,height,r_frame_rate,nb_read_frames,duration,sample_rate,channels -of compact "$movie" | tee info
ffmpeg -nostdin -v error -xerror -i "$movie" -f null -
ffmpeg -hide_banner -i "$movie" -af ebur128=peak=true -vn -f null - 2>&1 | tail -14
ffmpeg -v error -ss 1.46 -i "$movie" -frames:v 1 -q:v 2 -y 海报.jpg
ffmpeg -v error -i "$movie" -vf "select='eq(n,45)+eq(n,164)+eq(n,242)+eq(n,309)+eq(n,378)+eq(n,495)+eq(n,562)+eq(n,616)+eq(n,691)+eq(n,762)+eq(n,840)+eq(n,907)+eq(n,978)+eq(n,1070)+eq(n,1213)+eq(n,1306)+eq(n,1407)+eq(n,1490)+eq(n,1548)+eq(n,1629)+eq(n,1679)+eq(n,1738)+eq(n,1803)+eq(n,1901)+eq(n,1980)+eq(n,2044)+eq(n,2125)+eq(n,2227)+eq(n,2306)+eq(n,2405)+eq(n,2450)+eq(n,2459)',scale=384:216,tile=4x8:margin=3:padding=3:color=black" -frames:v 1 -q:v 2 -y board.jpg

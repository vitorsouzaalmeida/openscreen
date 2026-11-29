// Accesseurs pour les champs d'AVFormatContext que bindgen rend opaque
// (struct atteinte seulement par pointeur -> blob opaque). Compilé contre les
// VRAIS headers ffmpeg 8.x par le compilateur natif de la cible : offsets
// corrects, immunisé contre la version ET contre la plateforme.
#include <errno.h>
#include <libavformat/avformat.h>
#include <libavutil/error.h>

AVStream* sn_fmt_stream(AVFormatContext* s, int i) { return s->streams[i]; }
unsigned  sn_fmt_nb_streams(AVFormatContext* s)    { return s->nb_streams; }
// Durée du conteneur en AV_TIME_BASE (µs) ; AV_NOPTS_VALUE (négatif) si inconnue.
int64_t   sn_fmt_duration(AVFormatContext* s)      { return s->duration; }
AVIOContext* sn_fmt_get_pb(AVFormatContext* s)     { return s->pb; }
void      sn_fmt_set_pb(AVFormatContext* s, AVIOContext* p) { s->pb = p; }

// AVERROR(EAGAIN) tel que le compilateur de la cible le calcule : la reference a
// laquelle `ffi::AVERROR_EAGAIN` (ecrit en dur cote Rust) est confrontee par son test.
int sn_averror_eagain(void) { return AVERROR(EAGAIN); }
int sn_averror_eof(void)    { return AVERROR_EOF; }

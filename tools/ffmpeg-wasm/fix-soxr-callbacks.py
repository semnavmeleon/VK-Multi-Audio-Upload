"""Extend the upstream wasm-audio-resampler patch to SoXR's double-precision path."""
import sys
from pathlib import Path


root = Path(sys.argv[1]) / "src"


def update(name, transform):
    source = root / name
    before = source.read_text(encoding="utf-8")
    after = transform(before)
    if after == before:
        raise ValueError(f"Expected unmodified SoXR callback source: {name}")
    source.write_text(after, encoding="utf-8", newline="\n")


def convolution_callbacks(text, suffix):
    marker = f"_soxr_ordered_convolve{suffix}"
    partial = f"_soxr_ordered_partial_convolve{suffix}"
    start = text.index("rdft_cb_table _soxr_rdft")
    wrappers = f"""static void convolve(int n, void *setup, void *out, const void *coef)
{{ {marker}(n, setup, out, coef); }}
static void convolve_portion(int n, void *out, const void *coef)
{{ {partial}(n, out, coef); }}

"""
    return text[:start] + wrappers + text[start:].replace(marker, "convolve").replace(partial, "convolve_portion")


def double_precision(text):
    text = text.replace("#if WITH_CR64", '#if WITH_CR64\n#include "rdft_t.h"')
    text = text.replace("null(void) {return 0;}", "null(int n) { (void)n; return 0; }")
    text = text.replace("nothing(void) {}", "nothing(void *p) { (void)p; }")
    text = text.replace("double * H)", "void * H, void *scratch)")
    text = text.replace("(void)setup;}", "(void)setup; (void)scratch;}")
    text = text.replace("typedef void (* fn_t)(void);\nfn_t _soxr_rdft64_cb[] = {",
                        "static void reorder(int n, void *s, void *x, void *y) "
                        "{ (void)n; (void)s; (void)x; (void)y; }\nrdft_cb_table _soxr_rdft64_cb = {")
    text = text.replace("(fn_t)", "").replace("  multiplier,\n  nothing,", "  multiplier,\n  reorder,")
    return convolution_callbacks(text, "")


update("fft4g32.c", lambda text: convolution_callbacks(text, "_f"))
update("fft4g64.c", double_precision)
update("cr-core.c", lambda text: text.replace("extern fn_t RDFT_CB[];", "extern rdft_cb_table RDFT_CB;")
       .replace("poly_firs, RDFT_CB", "poly_firs, &RDFT_CB")
       .replace("#define RDFT_CB 0", "static rdft_cb_table RDFT_CB;"))

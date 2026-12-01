# Song Maker patch

This is the MIT-licensed `vst3-host` 0.9.0 crate from
[upstream commit ed054908](https://github.com/HelgeSverre/rust-vst3-host/tree/ed054908cfe057694d8cf037d0c39dfb5eb4c2ca/vst3-host).

On Windows, Syntronik 2 2.1.3 crashes at teardown after an unattached editor
view has been created and released. For its VST3 class, the host skips temporary
views and reads the dimensions from the real view once it is attached.

The same editor path is used for AmpliTube 5 and T-RackS 5 effects on Windows.
AmpliTube 5 can fault during final COM release after it has already produced
audio. Song Maker runs its renders in single-use child processes. T-RackS 5
effects also render in child processes because some failed during loading or
playback on Windows.

Retest metadata inspection, editor open and close, MIDI playback, and project
reload with the installed Syntronik 2 plug-in before removing this patch.

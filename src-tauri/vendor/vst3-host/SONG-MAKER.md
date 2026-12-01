# Song Maker patch

This is the MIT-licensed `vst3-host` 0.9.0 crate from
[upstream commit ed054908](https://github.com/HelgeSverre/rust-vst3-host/tree/ed054908cfe057694d8cf037d0c39dfb5eb4c2ca/vst3-host).

On Windows, Syntronik 2 2.1.3 crashes at teardown after an unattached editor
view has been created and released. For its VST3 class, the host skips temporary
views and reads the dimensions from the real view once it is attached.

Retest metadata inspection, editor open and close, MIDI playback, and project
reload with the installed Syntronik 2 plug-in before removing this patch.

# Generic GPU inventory refresh review

User requested the generic IPA update be delegated to Claude. This review
contains only pure inventory code and synthetic tests. No image, adapter,
credentials, real report, host identities or deployed files are provided.

Review collector.py and tests/test_gpu_names.py. Names must be obtained from
nvidia-smi when available, otherwise the local PCI name database via fixed
read-only lspci arguments. Match BDF and numeric vendor/device identity before
adopting names. Unknown names must preserve the numeric inventory and partial
status. Never infer a serial, GPU UUID, VRAM or workload readiness from PCI IDs.

Build design for review only: retain a verified generic IPA base and kernel,
preserve storage/RAID code byte-for-byte, refresh pci.ids during offline build,
and replace inventory code using a distinct local package version. Existing
report schema/version stays compatible because only optional GPU name fields
were added. A pinned dependency inventory==0.1.1 is retained, with the new
package local version 0.1.1+gpu20261029. No GPU kernel module/CUDA added.

Please identify bugs in identity/name matching or version design, and missing
synthetic cases. No edits, shell, delegation or hardware qualification claims.

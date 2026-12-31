This file can be edited only by human authors.

# Goals
- Platform for a live production environment for audio, video, light, graphics
- Easy to extend by 3rd party and AI agents
- Excellent performance of API and communication
- Orthogonal tools working together, unix philosophy
- Specialized engines for near hardware low latency performace
- Flexible configurable frontend composed of docking panels, where panels can be provided by extensions
- Multiple panels can be implemented, each for the best user UX for the particular job
- The state of show is described in the state, so restarts of outputs works, and late operators can immediately hop in
- Leverage existing good open source projects
- Use standard protocols for good cooperation
- Offer users unified UI and UX for whole show production
- Ahead of time preparation of show
- Remote production over the internet
- Allow quick last minute changes
- Replace need for OBS Studio, Atem, vMix, Mixing Station, ProPresenter, OpenLP, lighting software, led processor config

# Decisions
- Zenoh as base for communication because of its performance, no-broker requirement, low latency and low bandwidth, various features and protocols already implemented
- VanJS for frontend because of its small size and still good reactivity, not a requirement for panels
- GStreamer for modular audio/video processing pipelines
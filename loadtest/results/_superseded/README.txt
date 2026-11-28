Runs that are NOT used in the README, kept so nothing is hidden:

- s1-ramp-before.* (first version): the ramp only went up to 400 requests/s, where nothing broke yet; replaced by a longer ramp.
- s3-stampede-*.* (first version): my k6 script gave every user a DIFFERENT question (it used the iteration counter shared
  by all users), so nothing could coalesce. A bug in my script; fixed and re-run.
- s6-first-attempt/: the first complete Scenario 6 run. It was taken while the host's load average was about 16 (the 1-minute
  figure is in each file's extra.host block) and a share of the limiter decisions had fallen back to memory, i.e. Redis commands
  stalled for over a second. The two-replica ramp in it was far worse than the one-replica ramp, which a host stall explains
  better than the setup does. Scenario 6 was re-run once when the host was calmer (load average about 4).

# Homebrew formula for Studio Hub. This repository is its own tap:
#
#   brew tap filiphanes/studio https://github.com/filiphanes/studio
#   brew install studio-agent
#
# It installs the release executable (the app is embedded in it) from the GitHub release.
# The sha256 lines are written by the release workflow:
#   cargo rel formula release   (the release tool, core/release)
# See README.md, "Homebrew".
class StudioAgent < Formula
  desc "Distributed broadcast and show-control hub"
  homepage "https://github.com/filiphanes/studio"
  version "1.0.0"
  license "GPL-3.0-only"

  # The bundled extensions are JavaScript.
  depends_on "node"

  on_macos do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-macos-arm64.tar.xz"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-macos-amd64.tar.xz"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-linux-arm64.tar.xz"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-linux-amd64.tar.xz"
    end
  end

  def install
    # The archive holds one folder with the executable, its Node.js, the licences and the
    # QUICKSTART; Homebrew may already be inside it. The hub runs on Homebrew's Node.js.
    bin.install Dir["**/studio-agent"].first
    prefix.install Dir["**/{LICENSE,THIRD_PARTY_NOTICES}.txt"]
  end

  # brew services start studio-agent runs the hub in the background; its data/ and files/
  # folders live in $(brew --prefix)/var/studio-agent.
  service do
    run [opt_bin/"studio-agent"]
    working_dir var/"studio-agent"
    keep_alive true
    log_path var/"log/studio-agent.log"
    error_log_path var/"log/studio-agent.log"
  end

  test do
    assert_match "studio-agent #{version}", shell_output("#{bin}/studio-agent --version")
  end
end

# Homebrew formula for Studio Hub. This repository is its own tap:
#
#   brew tap filiphanes/studio https://github.com/filiphanes/studio
#   brew install studio-hub
#
# It installs the release executable (the app is embedded in it) from the GitHub release.
# The sha256 lines are written by the release workflow:
#   cargo rel formula release   (the release tool, core/release)
# See README.md, "Homebrew".
class StudioHub < Formula
  desc "Distributed broadcast and show-control hub"
  homepage "https://github.com/filiphanes/studio"
  version "1.0.0"
  license "MIT"

  # The bundled extensions are JavaScript.
  depends_on "node"

  on_macos do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-macos-arm64.zip"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-macos-amd64.zip"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-linux-arm64.tar.gz"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-linux-amd64.tar.gz"
    end
  end

  def install
    # The archive holds one folder with the executable and the QUICKSTART; Homebrew may
    # already be inside it.
    bin.install Dir["**/studio-hub"].first
  end

  # brew services start studio-hub runs the hub in the background; its data/ and files/
  # folders live in $(brew --prefix)/var/studio-hub.
  service do
    run [opt_bin/"studio-hub"]
    working_dir var/"studio-hub"
    keep_alive true
    log_path var/"log/studio-hub.log"
    error_log_path var/"log/studio-hub.log"
  end

  test do
    assert_match "studio-hub #{version}", shell_output("#{bin}/studio-hub --version")
  end
end

export const isNative = (platform: string, arch = process.env.RUNNER_ARCH) => {
  switch (arch?.toUpperCase()) {
    case 'X64': return platform === 'linux/amd64'
    case 'ARM64': return platform === 'linux/arm64' || platform === 'linux/arm64/v8'
    case 'ARM': return platform === 'linux/arm/v7'
    default: return false
  }
}

// buildDocker and testDocker pick the matching hosted runner for these platforms and emulate the others.
export const hasNativeRunner = (platform: string) => ['X64', 'ARM64'].some(arch => isNative(platform, arch))

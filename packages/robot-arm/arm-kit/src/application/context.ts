import type {
  CameraKeepOut,
  CartesianPose,
  MotionOptions,
  RobotArmProfile,
  ScreenProfile,
  ToolProfile,
} from '../contracts.js';
export interface VerificationEnvelope {
  cameraId: string;
  id: string;
  fingerprint: string;
  boundaries: readonly CameraKeepOut[];
}
export interface ApplicationContext {
  installationTeaching?: import('../contracts.js').InstallationTeaching;
  minimumTravelTipZMm?: number;
  verificationEnvelope?: VerificationEnvelope;
  robot: RobotArmProfile;
  tool: ToolProfile;
  screen: ScreenProfile;
}
export interface MotionTarget {
  name: string;
  pose: CartesianPose;
  options: MotionOptions;
}

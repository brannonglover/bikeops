import { GoogleAdsTag } from "./GoogleAdsTag";

export default function SignupLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <GoogleAdsTag />
      {children}
    </>
  );
}

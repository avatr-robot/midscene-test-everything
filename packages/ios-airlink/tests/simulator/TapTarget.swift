import SwiftUI

@main
struct TapTarget: App {
    @State private var tapped = false

    var body: some Scene {
        WindowGroup {
            GeometryReader { geometry in
                ZStack {
                    (tapped ? Color.green : Color.black).ignoresSafeArea()
                    Button {
                        tapped = true
                    } label: {
                        Rectangle().fill(Color.red).frame(width: 50, height: 50)
                    }
                    .buttonStyle(.plain)
                    .opacity(tapped ? 0 : 1)
                    .position(x: geometry.size.width * 0.3, y: geometry.size.height * 0.65)
                }
            }
            .ignoresSafeArea()
        }
    }
}

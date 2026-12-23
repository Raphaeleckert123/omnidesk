package br.omnidesk.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ServerPlugin.class);
        registerPlugin(TunnelPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
